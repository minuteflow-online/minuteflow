"use client";

// The dashboard's message inbox (under Quick Pick). Three tabs, four for a
// moderator:
//  • General  — objective + operation message boards, merged. Start a topic,
//               search and filter them, read, reply, and bin one here.
//  • Personal — direct messages and group chats (conversations + direct_messages).
//  • Comments — the in-app notification feed (the `messages` table the bell reads):
//               submission comments, @mentions, job orders, and new DMs.
//  • Admin    — moderation tier only (see canModerate prop): every private
//               conversation in the system, read-only. Same
//               /api/admin/conversations endpoints as AdminConversationsTab
//               on the admin panel's Private Messages tab — this is a second
//               place to reach the same oversight, not a different feature.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { getInitials, getAvatarColor } from "@/lib/utils";
import { AttachmentList, AttachmentPicker, useAttachmentComposer, type Attachment } from "@/components/AttachmentComposer";
import { useToast } from "@/contexts/ToastProvider";

type Project = { id: string; name: string };
type Comment = { id: number; body: string; created_at: string; author?: string; author_id?: string | null; edited_at?: string | null; attachments?: Attachment[] };
type Thread = { id: number; project_id: string; organization_id?: string | null; title: string; body: string; created_at: string; comment_count: number; comments: Comment[]; author_id?: string | null; edited_at?: string | null; attachments?: Attachment[] };
type Notif = { id: number; content: string; read: boolean; created_at: string; kind?: string | null };
export type Member = { id: string; full_name?: string | null; username?: string | null; avatar_url?: string | null };
export type Conversation = { id: string; is_group: boolean; title: string; members: { id: string; name: string; avatar_url?: string | null }[]; last_message: { body: string; created_at: string; mine: boolean } | null; unread: number; updated_at: string; archived: boolean };
type DM = { id: number; body: string; created_at: string; edited_at?: string | null; mine: boolean; sender_name: string; sender_id?: string | null; attachments?: Attachment[] };

// ── Admin (moderator-only oversight of everyone's Personal conversations) ──
type AdminConvListItem = {
  id: string;
  is_group: boolean;
  title: string;
  members: { id: string; name: string }[];
  message_count: number;
  last_message: { body: string; created_at: string } | null;
  updated_at: string;
};
type AdminMsg = { id: number; body: string; created_at: string; edited_at?: string | null; sender_id: string; sender_name: string; attachments?: Attachment[] };
type AdminConvDetail = {
  conversation: { id: string; is_group: boolean; title: string | null; members: { id: string; name: string; avatar_url: string | null }[] };
  messages: AdminMsg[];
};

type Tab = "general" | "personal" | "comments" | "admin";

// A synthetic pick in the @mention list, not a real teammate — @everyone (or
// @all, both work — see notifyMentions.ts) notifies every active team member
// on General, same delivery (bell + Telegram) as naming someone by hand.
const EVERYONE_MENTION: Member = { id: "__everyone__", full_name: "Everyone" };

const URL_PATTERN = /(https?:\/\/[^\s]+)/g;
// A URL glued straight into the sentence ("check this out: https://x.com/y.")
// tends to drag trailing punctuation along with it — split that back off so
// the link itself doesn't end in a period, comma, or closing bracket that was
// never part of it.
const URL_TRAILING_PUNCTUATION = /[.,!?;:)\]"']+$/;

function escapeRegex(s: string) { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

/**
 * Turns "@Full Name", "@everyone" or "@all" into a highlighted span —
 * matched against actual team member names, the same way notifyMentions.ts
 * parses the same text server-side, so a stray "@" in ordinary text is never
 * mistaken for a mention.
 */
function highlightMentions(text: string, knownNames: string[]): ReactNode {
  if (knownNames.length === 0) return text;
  const names = Array.from(new Set([...knownNames, "everyone", "all"]));
  const pattern = names.slice().sort((a, b) => b.length - a.length).map(escapeRegex).join("|");
  const re = new RegExp(`@(${pattern})\\b`, "gi");
  const parts = text.split(re);
  if (parts.length === 1) return text;
  return parts.map((part, i) =>
    i % 2 === 1 ? (
      <span key={i} className="text-slate-blue font-semibold">{`@${part}`}</span>
    ) : (
      part
    )
  );
}

/**
 * Turns any bare https:// URL sitting inside typed text into a real link —
 * for the message someone just types, as opposed to the dedicated Link field
 * — and any @mention of a real team member into a highlighted span.
 * `mentionNames` is optional so callers that don't have a member list handy
 * still get URL-linkifying as before.
 */
function linkifyText(text: string, mentionNames: string[] = []): ReactNode {
  const parts = text.split(URL_PATTERN);
  return parts.map((part, i) => {
    if (i % 2 === 0) return <span key={i}>{highlightMentions(part, mentionNames)}</span>;
    const trailingMatch = part.match(URL_TRAILING_PUNCTUATION);
    const trailing = trailingMatch ? trailingMatch[0] : "";
    const url = trailing ? part.slice(0, -trailing.length) : part;
    return (
      <span key={i}>
        <a href={url} target="_blank" rel="noreferrer" className="text-slate-blue underline hover:no-underline break-all">
          {url}
        </a>
        {trailing}
      </span>
    );
  });
}

// A DM reply carries the message it answers as its opening line —
// "> Name: words", then a blank line — rather than a reply_to column, so it
// needs no schema change, reads naturally in the Telegram ping, and an older
// client just shows the quote as plain text.
const REPLY_QUOTE = /^> ([^:\n]{1,80}): ([^\n]*)\n\n?/;

export function splitReplyQuote(body: string): { quote: { name: string; text: string } | null; prefix: string; text: string } {
  const m = body.match(REPLY_QUOTE);
  if (!m) return { quote: null, prefix: "", text: body };
  return { quote: { name: m[1], text: m[2] }, prefix: m[0], text: body.slice(m[0].length) };
}

function replyQuoteFor(name: string, body: string): string {
  // Quote only the words that message added, not a quote it was carrying.
  const words = splitReplyQuote(body).text.replace(/\s+/g, " ").trim();
  return `> ${name}: ${words.length > 120 ? `${words.slice(0, 120)}…` : words}\n\n`;
}

export function ago(iso: string) {
  const s = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}
export const nameOf = (m: Member) => m.full_name || m.username || "?";
// The admin endpoints return {id, name, avatar_url} rather than a full
// profile — this adapts one into the shape Avatar/nameOf already expect.
export const asMember = (id: string, name: string, avatar_url: string | null): Member => ({ id, full_name: name, avatar_url });

/**
 * A person, small. Their photo when they have one, otherwise the initials
 * circle used everywhere else in the app, coloured from their name so the same
 * person is the same colour wherever they appear.
 */
export function Avatar({ member, name, size = 18 }: { member?: Member; name?: string; size?: number }) {
  const label = member ? nameOf(member) : name || "?";
  const style = { width: size, height: size, fontSize: Math.round(size * 0.42) };
  if (member?.avatar_url) {
    // eslint-disable-next-line @next/next/no-img-element
    return (
      <img
        src={member.avatar_url}
        alt={label}
        title={label}
        style={style}
        className="rounded-full object-cover shrink-0 border border-white"
      />
    );
  }
  return (
    <span
      title={label}
      style={{ ...style, backgroundColor: getAvatarColor(label) }}
      className="inline-flex items-center justify-center rounded-full font-bold text-white shrink-0 border border-white"
    >
      {getInitials(label)}
    </span>
  );
}

export default function DashboardMessagePanel({ currentUserId, canModerate = false, onCommunicationActivity, isClient = false }: { currentUserId: string; canModerate?: boolean; onCommunicationActivity?: () => void; /** Client dashboard: the Trash list is agency-only, so it isn't requested. */ isClient?: boolean }) {
  // A "sent you a message" bell notification carries no conversation id of
  // its own (a DM notification only knows who sent it) — this resolves that
  // via the same find-or-create-a-1:1 call startChat already uses, then
  // opens it, so clicking the notification lands you in the actual thread
  // instead of just the Personal tab's conversation list.
  const searchParams = useSearchParams();
  const { showToast } = useToast();
  const [tab, setTab] = useState<Tab>("general");
  // Expanded moves this exact panel into an overlay rather than rendering a
  // second copy, so whatever you were reading or typing survives the switch.
  const [expanded, setExpanded] = useState(false);
  // General has no read state of its own, so "new" means posted since you last
  // had the tab open. Kept per person in localStorage — this is an attention
  // cue, not a record, so it does not need to survive a new browser.
  const [lastSeenGeneral, setLastSeenGeneral] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  // ── General (objective + operation threads) ────────────────────────────────
  const [projects, setProjects] = useState<Project[]>([]);
  const [threads, setThreads] = useState<Thread[]>([]);
  const [gLoading, setGLoading] = useState(true);
  const [activeThread, setActiveThread] = useState<Thread | null>(null);
  const [reply, setReply] = useState("");
  const [search, setSearch] = useState("");
  const [projectFilter, setProjectFilter] = useState("all");
  const [composingTopic, setComposingTopic] = useState(false);
  // False when the server refuses this user the agency's General board (a VA
  // who works only for a client) — "+ New topic" only ever posts there.
  const [generalOpen, setGeneralOpen] = useState(true);
  const [topicTitle, setTopicTitle] = useState("");
  // General boards this person belongs to (the agency's and/or client
  // teams'). With more than one, the composer asks which; topics on a client
  // team's board are labelled with that client's name.
  const [boards, setBoards] = useState<Array<{ id: string | null; name: string }>>([]);
  const [topicBoard, setTopicBoard] = useState<string>("");
  const [topicBody, setTopicBody] = useState("");
  const topicComposer = useAttachmentComposer();
  const replyComposer = useAttachmentComposer();
  const dmComposer = useAttachmentComposer();
  const [busyThread, setBusyThread] = useState<number | null>(null);
  // Trashed topics are hidden from everyone; an admin can read them back here
  // and put one returned. The endpoint answers with isAdmin so the Trash option
  // is simply absent for everyone else.
  const [trashed, setTrashed] = useState<Thread[]>([]);
  const [canSeeTrash, setCanSeeTrash] = useState(false);
  // Archived topics are filed away, not deleted: still readable by everyone,
  // just out of the main list.
  const [archived, setArchived] = useState<Thread[]>([]);
  // Editing one of your own replies in place. Only the words change; who said
  // it and when it was said stay put, with an "edited" mark so nobody is
  // quietly rewritten.
  const [editingComment, setEditingComment] = useState<number | null>(null);
  const [editCommentText, setEditCommentText] = useState("");
  // Same idea, for the topic's own title/body — the PATCH route and the
  // edited_at label already existed for this; there was just no button.
  const [editingTopic, setEditingTopic] = useState(false);
  const [editTopicTitle, setEditTopicTitle] = useState("");
  const [editTopicBody, setEditTopicBody] = useState("");
  // Typing "@" opens a name list; picking one completes the mention. Keyed by
  // which box is being typed in, so the reply box and the topic body can each
  // have their own picker without sharing state.
  const [mentionFor, setMentionFor] = useState<"reply" | "topic" | "dm" | null>(null);
  const [mentionQuery, setMentionQuery] = useState("");

  // ── Comments feed ──────────────────────────────────────────────────────────
  const [notifs, setNotifs] = useState<Notif[]>([]);

  // ── Personal (DMs + groups) ────────────────────────────────────────────────
  const [convs, setConvs] = useState<Conversation[]>([]);
  const [activeConv, setActiveConv] = useState<Conversation | null>(null);
  const [dms, setDms] = useState<DM[]>([]);
  const [dmText, setDmText] = useState("");
  // team excludes you, because the DM picker should not offer you yourself.
  // Avatars need everyone including you, or your own posts render as "?".
  const [team, setTeam] = useState<Member[]>([]);
  const [allMembers, setAllMembers] = useState<Member[]>([]);
  const [composingChat, setComposingChat] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [groupTitle, setGroupTitle] = useState("");
  const [sending, setSending] = useState(false);
  const dmEndRef = useRef<HTMLDivElement>(null);
  // Editing one of your own DMs in place — same shape as editing a comment.
  const [editingDm, setEditingDm] = useState<number | null>(null);
  const [editDmText, setEditDmText] = useState("");
  // The message the next send answers — quoted at the top of it (see REPLY_QUOTE).
  const [replyingTo, setReplyingTo] = useState<DM | null>(null);
  const dmInputRef = useRef<HTMLTextAreaElement>(null);
  // Deleting a single DM (sender-only) or the whole conversation (any member)
  // — id of whichever one is mid-request, so its button can show busy and
  // nothing else double-fires while it's in flight.
  const [busyDm, setBusyDm] = useState<number | null>(null);
  const [busyConv, setBusyConv] = useState<string | null>(null);
  // Archiving is per-viewer: it hides a conversation from your own list, not
  // your conversation partner's. Loaded lazily, same idea as General's
  // archived/trash lists.
  const [viewingArchivedConvs, setViewingArchivedConvs] = useState(false);
  const [archivedConvs, setArchivedConvs] = useState<Conversation[]>([]);

  // ── Admin (moderator-only, read-only) ───────────────────────────────────────
  const [adminConvs, setAdminConvs] = useState<AdminConvListItem[]>([]);
  const [adminLoading, setAdminLoading] = useState(false);
  const [adminSearch, setAdminSearch] = useState("");
  const [activeAdminConv, setActiveAdminConv] = useState<AdminConvListItem | null>(null);
  const [adminDetail, setAdminDetail] = useState<AdminConvDetail | null>(null);
  const [adminDetailLoading, setAdminDetailLoading] = useState(false);

  useEffect(() => {
    try {
      setLastSeenGeneral(localStorage.getItem(`mf-msg-seen:${currentUserId}`));
    } catch {
      // Private window or blocked storage — everything just reads as seen.
    }
  }, [currentUserId]);

  // Opening General marks it read, so the cue clears the moment you look.
  useEffect(() => {
    if (tab !== "general") return;
    const now = new Date().toISOString();
    setLastSeenGeneral(now);
    try {
      localStorage.setItem(`mf-msg-seen:${currentUserId}`, now);
    } catch {
      // Nothing to do — the badge simply will not persist.
    }
  }, [tab, currentUserId, threads]);

  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setExpanded(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [expanded]);

  const projectName = useMemo(() => new Map(projects.map((p) => [p.id, p.name])), [projects]);
  const boardName = useMemo(() => new Map(boards.filter((b) => b.id).map((b) => [b.id as string, b.name])), [boards]);
  const threadPlace = (t: Thread) =>
    t.organization_id ? boardName.get(t.organization_id) ?? "Client team" : projectName.get(t.project_id) ?? "Project";
  const memberById = useMemo(() => new Map(allMembers.map((m) => [m.id, m])), [allMembers]);
  // Real team member names, for telling an actual @mention apart from a
  // stray "@" in ordinary text when highlighting rendered messages.
  const mentionNames = useMemo(() => allMembers.map(nameOf), [allMembers]);

  /** Everyone who has said something in a topic: its author, then repliers. */
  const participantsOf = (t: Thread) => {
    const ids: string[] = [];
    if (t.author_id) ids.push(t.author_id);
    for (const c of t.comments ?? []) if (c.author_id && !ids.includes(c.author_id)) ids.push(c.author_id);
    return ids;
  };

  // Threads narrowed by the search box and the project dropdown. Matching on
  // title, body and project name, so typing an objective name finds its topics.
  const visibleThreads = useMemo(() => {
    const q = search.trim().toLowerCase();
    return threads.filter((t) => {
      if (projectFilter !== "all" && (t.title || "Untitled") !== projectFilter) return false;
      if (!q) return true;
      return (
        (t.title ?? "").toLowerCase().includes(q) ||
        (t.body ?? "").toLowerCase().includes(q) ||
        (projectName.get(t.project_id) ?? "").toLowerCase().includes(q)
      );
    });
  }, [threads, search, projectFilter, projectName]);

  useEffect(() => {
    if (isClient) return;
    fetch("/api/project-messages/trash", { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => {
        setCanSeeTrash(Boolean(d.isAdmin));
        setTrashed((d.messages ?? []) as Thread[]);
      })
      .catch(() => {});
  }, [reloadKey, isClient]);

  useEffect(() => {
    fetch("/api/project-messages?general=1&archived=1", { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => setArchived((d.messages ?? []) as Thread[]))
      .catch(() => {});
  }, [reloadKey]);

  const saveCommentEdit = useCallback(
    async (threadId: number, commentId: number) => {
      const text = editCommentText.trim();
      if (!text) return;
      const r = await fetch(
        `/api/project-messages/${threadId}/comments?commentId=${commentId}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ body: text }),
        }
      );
      if (r.ok) {
        setEditingComment(null);
        setEditCommentText("");
        setReloadKey((k) => k + 1);
        showToast("success", "Reply updated");
      } else {
        showToast("error", "Couldn't update that reply. Please try again.");
      }
    },
    [editCommentText, showToast]
  );

  const saveTopicEdit = useCallback(async () => {
    if (!activeThread) return;
    const title = editTopicTitle.trim();
    const body = editTopicBody.trim();
    if (!title || !body) return;
    const r = await fetch(`/api/project-messages?id=${activeThread.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, body }),
    });
    if (r.ok) {
      const d = await r.json().catch(() => ({}));
      setEditingTopic(false);
      setActiveThread((a) =>
        a ? { ...a, title: d.message?.title ?? title, body: d.message?.body ?? body, edited_at: d.message?.edited_at ?? new Date().toISOString() } : a
      );
      setReloadKey((k) => k + 1);
      showToast("success", "Topic updated");
    } else {
      showToast("error", "Couldn't update that topic. Please try again.");
    }
  }, [activeThread, editTopicTitle, editTopicBody, showToast]);

  const setThreadArchived = useCallback(async (t: Thread, next: boolean) => {
    setBusyThread(t.id);
    try {
      const r = await fetch(`/api/project-messages?id=${t.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ archived: next }),
      });
      if (r.ok) {
        setActiveThread(null);
        setReloadKey((k) => k + 1);
        showToast("success", next ? "Topic archived" : "Topic restored");
      } else {
        showToast("error", next ? "Couldn't archive that topic." : "Couldn't restore that topic.");
      }
    } finally {
      setBusyThread(null);
    }
  }, [showToast]);

  const restoreThread = useCallback(async (t: Thread) => {
    setBusyThread(t.id);
    try {
      const r = await fetch("/api/project-messages/trash", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: t.id }),
      });
      if (r.ok) {
        setReloadKey((k) => k + 1);
        showToast("success", "Topic restored");
      } else {
        showToast("error", "Couldn't restore that topic.");
      }
    } finally {
      setBusyThread(null);
    }
  }, [showToast]);

  // The dropdown lists the topics themselves — what people named them.
  const topicTitles = useMemo(
    () => Array.from(new Set(threads.map((t) => t.title || "Untitled"))).sort(),
    [threads]
  );

  // The partial name being typed after an "@", or null when the caret is not
  // in a mention. Only the run of characters since the last "@" counts, and a
  // space closes it — "@ann smith" is a finished mention plus a word.
  const mentionFragment = (text: string) => {
    const at = text.lastIndexOf("@");
    if (at === -1) return null;
    const after = text.slice(at + 1);
    if (/\s/.test(after)) return null;
    return after;
  };

  const onMentionInput = (value: string, which: "reply" | "topic" | "dm") => {
    const frag = mentionFragment(value);
    if (frag === null) {
      setMentionFor(null);
      setMentionQuery("");
    } else {
      setMentionFor(which);
      setMentionQuery(frag);
    }
  };

  const applyMention = (
    text: string,
    member: Member,
    set: (v: string) => void
  ) => {
    const at = text.lastIndexOf("@");
    set(text.slice(0, at) + "@" + nameOf(member) + " ");
    setMentionFor(null);
    setMentionQuery("");
  };

  const mentionMatches = useMemo(() => {
    const q = mentionQuery.trim().toLowerCase();
    const list = q ? team.filter((m) => nameOf(m).toLowerCase().includes(q)) : team;
    // Offered whenever what's typed so far could still be heading toward
    // "everyone" or "all" — "@ev", "@a", "@everyone" all surface it — but not
    // once it's clearly become someone's actual name, so it doesn't sit atop
    // every ordinary mention.
    const towardEveryone = !q || "everyone".startsWith(q) || "all".startsWith(q);
    return (towardEveryone ? [EVERYONE_MENTION, ...list] : list).slice(0, 6);
  }, [team, mentionQuery]);

  // Same idea as mentionMatches, but scoped to whoever is actually in the
  // open conversation rather than the whole team — @everyone here only means
  // everyone in this chat (see notifyMentions' restrictToIds).
  const dmMentionMatches = useMemo(() => {
    const q = mentionQuery.trim().toLowerCase();
    const convMembers = (activeConv?.members ?? []).map((m) => memberById.get(m.id) ?? asMember(m.id, m.name, null));
    const list = q ? convMembers.filter((m) => nameOf(m).toLowerCase().includes(q)) : convMembers;
    const towardEveryone = !q || "everyone".startsWith(q) || "all".startsWith(q);
    return (towardEveryone ? [EVERYONE_MENTION, ...list] : list).slice(0, 6);
  }, [activeConv, memberById, mentionQuery]);

  const createTopic = useCallback(async () => {
    if (!topicTitle.trim() || (!topicBody.trim() && !topicComposer.hasAttachment)) return;
    setSending(true);
    try {
      const r = await fetch("/api/project-messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: topicTitle.trim(),
          body: topicBody.trim() || topicComposer.fallbackBody,
          ...(boards.length > 1 ? { organization_id: topicBoard || null } : {}),
        }),
      });
      if (r.ok) {
        const d = await r.json().catch(() => ({}));
        if (d.message?.id) await topicComposer.flush("project_message", d.message.id);
        setComposingTopic(false);
        setTopicTitle("");
        setTopicBody("");
        setReloadKey((k) => k + 1);
        onCommunicationActivity?.();
      } else {
        showToast("error", "Couldn't post that topic. Please try again.");
      }
    } finally {
      setSending(false);
    }
  }, [topicTitle, topicBody, topicComposer, onCommunicationActivity, boards.length, topicBoard, showToast]);

  // Soft delete: the route stamps deleted_at, so the topic leaves every list
  // without the replies underneath it being destroyed. Author or admin only,
  // enforced server-side.
  const trashThread = useCallback(
    async (t: Thread) => {
      if (!confirm(`Move "${t.title || "Untitled"}" to trash?\n\nIt disappears from Messages. Replies are kept.`)) return;
      setBusyThread(t.id);
      try {
        const r = await fetch(`/api/project-messages?id=${t.id}`, { method: "DELETE" });
        if (r.ok) {
          setActiveThread(null);
          setReloadKey((k) => k + 1);
          showToast("success", "Topic moved to trash");
        } else {
          showToast("error", "Couldn't move that topic to trash.");
        }
      } finally {
        setBusyThread(null);
      }
    },
    [showToast]
  );

  // General: objectives + operations and their threads.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      setGLoading(true);
      try {
        const [obj, op] = await Promise.all([
          fetch("/api/projects?mine=true&kind=objective", { cache: "no-store" }).then((r) => r.json()).catch(() => ({})),
          fetch("/api/projects?mine=true&kind=operation", { cache: "no-store" }).then((r) => r.json()).catch(() => ({})),
        ]);
        if (cancelled) return;
        const all = [...((obj.projects ?? []) as Project[]), ...((op.projects ?? []) as Project[])];
        setProjects(all);
        const ids = all.map((p) => p.id).join(",");
        const [fromProjects, general] = await Promise.all([
          ids
            ? fetch(`/api/projects/messages-overview?projectIds=${ids}`, { cache: "no-store" })
                .then((r) => r.json())
                .catch(() => ({}))
            : Promise.resolve({}),
          fetch("/api/project-messages?general=1", { cache: "no-store" })
            .then((r) => {
              setGeneralOpen(r.status !== 403);
              return r.json();
            })
            .catch(() => ({})),
        ]);
        if (cancelled) return;
        // /api/project-messages returns each post's replies under
        // project_message_comments (the raw column name — ProjectMessageBoard,
        // the other consumer of this same route, reads it as-is) rather than
        // under `comments`, which is what this Thread type and every render
        // below it expects. /api/projects/messages-overview already does this
        // same rename server-side for fromProjects; general topics need it
        // done here instead, or a reply is only ever visible for the one
        // render right after posting it, before the next refetch drops it.
        // Each raw comment's author arrives nested (author: {full_name,
        // username}, matching authorSelect) rather than flattened to a
        // string the way this Comment type expects — same shape
        // messages-overview's own server-side transform above starts from.
        type RawComment = Omit<Comment, "author"> & { author?: { full_name?: string | null; username?: string | null } | null };
        type RawGeneralThread = Omit<Thread, "comments" | "comment_count"> & { project_message_comments?: RawComment[] };
        const boardList = (general.boards ?? []) as Array<{ id: string | null; name: string }>;
        setBoards(boardList);
        setTopicBoard((cur) => (cur && boardList.some((b) => b.id === cur) ? cur : boardList[0]?.id ?? ""));
        const generalThreads: Thread[] = ((general.messages ?? []) as RawGeneralThread[]).map((m) => {
          const comments: Comment[] = (m.project_message_comments ?? []).map((c) => ({
            ...c,
            author: c.author?.full_name || c.author?.username || "Someone",
          }));
          return { ...m, comments, comment_count: comments.length };
        });
        const merged = [
          ...generalThreads,
          ...((fromProjects.messages ?? []) as Thread[]),
        ].sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
        setThreads(merged);
      } finally { if (!cancelled) setGLoading(false); }
    })();
    return () => { cancelled = true; };
  }, [reloadKey]);

  // Comments feed, realtime.
  useEffect(() => {
    const supabase = createClient();
    let channel: ReturnType<typeof supabase.channel> | null = null;
    const load = async () => {
      // Comments is for remarks on work — submissions, mentions, job orders.
      // A direct message belongs in Personal and nowhere else.
      const { data } = await supabase
        .from("messages")
        .select("id, content, read, created_at, kind")
        .eq("target_user_id", currentUserId)
        .or("kind.is.null,kind.neq.message")
        .order("created_at", { ascending: false })
        .limit(30);
      setNotifs((data ?? []) as Notif[]);
    };
    void load();
    channel = supabase.channel("dash-inbox").on("postgres_changes", { event: "INSERT", schema: "public", table: "messages", filter: `target_user_id=eq.${currentUserId}` }, () => { void load(); setReloadKey((k) => k + 1); }).subscribe();
    return () => { if (channel) void supabase.removeChannel(channel); };
  }, [currentUserId]);

  // Personal: conversations + team list. Poll while on the Personal tab.
  const loadConvs = useCallback(async () => {
    const d = await fetch("/api/conversations", { cache: "no-store" }).then((r) => r.json()).catch(() => ({}));
    setConvs((d.conversations ?? []) as Conversation[]);
  }, []);
  useEffect(() => { void loadConvs(); }, [loadConvs, reloadKey]);
  const loadArchivedConvs = useCallback(async () => {
    const d = await fetch("/api/conversations?archived=1", { cache: "no-store" }).then((r) => r.json()).catch(() => ({}));
    setArchivedConvs((d.conversations ?? []) as Conversation[]);
  }, []);
  useEffect(() => { void loadArchivedConvs(); }, [loadArchivedConvs, reloadKey]);
  useEffect(() => {
    if (tab !== "personal") return;
    const t = setInterval(() => void loadConvs(), 15000);
    return () => clearInterval(t);
  }, [tab, loadConvs]);
  useEffect(() => {
    fetch("/api/team-members", { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => {
        const members = (d.members ?? []) as Member[];
        setAllMembers(members);
        setTeam(members.filter((m) => m.id !== currentUserId));
      })
      .catch(() => {});
  }, [currentUserId]);

  // Admin: every conversation in the system, moderator-only. Loaded lazily —
  // only once the Admin tab is actually opened, and only for someone who can
  // see it at all — so a non-moderator's dashboard never makes this call.
  useEffect(() => {
    if (tab !== "admin" || !canModerate) return;
    let cancelled = false;
    setAdminLoading(true);
    fetch("/api/admin/conversations", { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => { if (!cancelled) setAdminConvs((d.conversations ?? []) as AdminConvListItem[]); })
      .catch(() => {})
      .finally(() => { if (!cancelled) setAdminLoading(false); });
    return () => { cancelled = true; };
  }, [tab, canModerate, reloadKey]);

  const openAdminConv = useCallback(async (c: AdminConvListItem) => {
    setActiveAdminConv(c);
    setAdminDetail(null);
    setAdminDetailLoading(true);
    try {
      const d = await fetch(`/api/admin/conversations/${c.id}/messages`, { cache: "no-store" }).then((r) => r.json()).catch(() => ({}));
      if (d.conversation) setAdminDetail(d as AdminConvDetail);
    } finally {
      setAdminDetailLoading(false);
    }
  }, []);

  const visibleAdminConvs = useMemo(() => {
    const q = adminSearch.trim().toLowerCase();
    if (!q) return adminConvs;
    return adminConvs.filter(
      (c) =>
        c.title.toLowerCase().includes(q) ||
        c.members.some((m) => m.name.toLowerCase().includes(q)) ||
        (c.last_message?.body ?? "").toLowerCase().includes(q)
    );
  }, [adminConvs, adminSearch]);

  const adminMemberById = useMemo(
    () => new Map((adminDetail?.conversation.members ?? []).map((m) => [m.id, m])),
    [adminDetail]
  );

  const openConv = useCallback(async (c: Conversation) => {
    setActiveConv(c);
    setReplyingTo(null);
    const d = await fetch(`/api/conversations/${c.id}/messages`, { cache: "no-store" }).then((r) => r.json()).catch(() => ({}));
    setDms((d.messages ?? []) as DM[]);
    void loadConvs();
    setTimeout(() => dmEndRef.current?.scrollIntoView({ block: "end" }), 50);
  }, [loadConvs]);

  // Same find-or-reuse-a-1:1 call startChat makes when composing a new DM —
  // here it's driven by a userId (from a notification) instead of a picked
  // contact, so there's no group/title path to worry about.
  const openConversationWithUser = useCallback(
    async (userId: string, memo = false) => {
      const r = await fetch("/api/conversations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // memo=1 links open the separate Memo questions chat, not the regular DM.
        body: JSON.stringify(memo ? { member_ids: [userId], kind: "memo" } : { member_ids: [userId] }),
      });
      if (!r.ok) return;
      const d = await r.json();
      const list = (await fetch("/api/conversations", { cache: "no-store" }).then((x) => x.json()).catch(() => ({}))).conversations as
        | Conversation[]
        | undefined;
      const conv = list?.find((c) => c.id === d.conversation_id);
      if (conv) void openConv(conv);
    },
    [openConv]
  );

  // A "sent you a message" notification links here as
  // /dashboard?dmUserId=<sender>. Runs once per link click — the query
  // param doesn't change again after that, so re-navigating to the same
  // conversation manually afterward isn't fought by this effect.
  useEffect(() => {
    const dmUserId = searchParams.get("dmUserId");
    if (!dmUserId) return;
    setTab("personal");
    void openConversationWithUser(dmUserId, searchParams.get("memo") === "1");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  // Poll the open conversation's messages.
  useEffect(() => {
    if (tab !== "personal" || !activeConv) return;
    const t = setInterval(async () => {
      const d = await fetch(`/api/conversations/${activeConv.id}/messages`, { cache: "no-store" }).then((r) => r.json()).catch(() => ({}));
      setDms((d.messages ?? []) as DM[]);
    }, 8000);
    return () => clearInterval(t);
  }, [tab, activeConv]);

  const sendDm = useCallback(async () => {
    if (!activeConv || (!dmText.trim() && !dmComposer.hasAttachment)) return;
    setSending(true);
    try {
      const quote = replyingTo ? replyQuoteFor(replyingTo.sender_name, replyingTo.body) : "";
      const r = await fetch(`/api/conversations/${activeConv.id}/messages`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ body: quote + (dmText.trim() || dmComposer.fallbackBody) }) });
      if (r.ok) {
        const d = await r.json();
        setDms((prev) => [...prev, d.message]);
        setDmText("");
        setReplyingTo(null);
        if (d.message?.id) {
          await dmComposer.flush("direct_message", d.message.id);
          // Attachments just landed after the optimistic append above, which
          // has none — refetch this one conversation so they show without
          // waiting for the 8s poll.
          const refreshed = await fetch(`/api/conversations/${activeConv.id}/messages`, { cache: "no-store" }).then((res) => res.json()).catch(() => ({}));
          if (refreshed.messages) setDms(refreshed.messages);
        }
        void loadConvs();
        setTimeout(() => dmEndRef.current?.scrollIntoView({ block: "end" }), 50);
      } else {
        showToast("error", "Couldn't send that message. Please try again.");
      }
    } finally { setSending(false); }
  }, [activeConv, dmText, loadConvs, dmComposer, replyingTo, showToast]);

  const saveDmEdit = useCallback(async (messageId: number) => {
    if (!activeConv) return;
    if (!editDmText.trim()) return;
    // The edit box only holds the reply's own words — keep the quote it answers.
    const text = splitReplyQuote(dms.find((m) => m.id === messageId)?.body ?? "").prefix + editDmText.trim();
    const r = await fetch(`/api/conversations/${activeConv.id}/messages?messageId=${messageId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body: text }),
    });
    if (r.ok) {
      const d = await r.json().catch(() => ({}));
      setDms((prev) =>
        prev.map((m) => (m.id === messageId ? { ...m, body: d.message?.body ?? text, edited_at: d.message?.edited_at ?? new Date().toISOString() } : m))
      );
      setEditingDm(null);
      setEditDmText("");
      showToast("success", "Message updated");
    } else {
      showToast("error", "Couldn't update that message. Please try again.");
    }
  }, [activeConv, editDmText, dms, showToast]);

  // Soft delete: the route stamps deleted_at, so the message leaves the
  // thread without touching anyone else's copy of the conversation.
  // Sender-only, same rule as editing it.
  const deleteDm = useCallback(async (messageId: number) => {
    if (!activeConv) return;
    if (!confirm("Delete this message? This can't be undone from here.")) return;
    setBusyDm(messageId);
    try {
      const r = await fetch(`/api/conversations/${activeConv.id}/messages?messageId=${messageId}`, { method: "DELETE" });
      if (r.ok) {
        setDms((prev) => prev.filter((m) => m.id !== messageId));
        showToast("success", "Message deleted");
      } else {
        showToast("error", "Couldn't delete that message. Please try again.");
      }
    } finally {
      setBusyDm(null);
    }
  }, [activeConv, showToast]);

  // Archiving is per-viewer — it only ever changes what shows in *your* list.
  const setConvArchived = useCallback(async (c: Conversation, next: boolean) => {
    setBusyConv(c.id);
    try {
      const r = await fetch(`/api/conversations/${c.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ archived: next }),
      });
      if (r.ok) {
        setActiveConv(null);
        await Promise.all([loadConvs(), loadArchivedConvs()]);
        showToast("success", next ? "Conversation archived" : "Conversation restored");
      } else {
        showToast("error", next ? "Couldn't archive that conversation." : "Couldn't restore that conversation.");
      }
    } finally {
      setBusyConv(null);
    }
  }, [loadConvs, loadArchivedConvs, showToast]);

  // Removes the whole conversation for every member, not just you — there's
  // no single "owner" of a DM the way a General topic has an author.
  const deleteConv = useCallback(async (c: Conversation) => {
    if (!confirm(`Delete this conversation${c.is_group ? "" : ` with ${c.title}`}? It disappears for everyone in it. This can't be undone from here.`)) return;
    setBusyConv(c.id);
    try {
      const r = await fetch(`/api/conversations/${c.id}`, { method: "DELETE" });
      if (r.ok) {
        setActiveConv(null);
        await Promise.all([loadConvs(), loadArchivedConvs()]);
        showToast("success", "Conversation deleted");
      } else {
        showToast("error", "Couldn't delete that conversation.");
      }
    } finally {
      setBusyConv(null);
    }
  }, [loadConvs, loadArchivedConvs, showToast]);

  const startChat = useCallback(async () => {
    const ids = Array.from(picked);
    if (ids.length === 0) return;
    setSending(true);
    try {
      const r = await fetch("/api/conversations", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ member_ids: ids, title: groupTitle.trim() || null, is_group: ids.length > 1 }) });
      if (r.ok) {
        const d = await r.json();
        setComposingChat(false); setPicked(new Set()); setGroupTitle("");
        await loadConvs();
        const conv = (await fetch("/api/conversations", { cache: "no-store" }).then((x) => x.json()).catch(() => ({}))).conversations?.find((c: Conversation) => c.id === d.conversation_id);
        if (conv) void openConv(conv);
      } else {
        showToast("error", "Couldn't start that conversation. Please try again.");
      }
    } finally { setSending(false); }
  }, [picked, groupTitle, loadConvs, openConv, showToast]);

  const submitReply = useCallback(async () => {
    if (!activeThread || (!reply.trim() && !replyComposer.hasAttachment)) return;
    const r = await fetch(`/api/project-messages/${activeThread.id}/comments`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ body: reply.trim() || replyComposer.fallbackBody }) });
    if (r.ok) {
      const d = await r.json().catch(() => ({}));
      setReply("");
      if (d.comment?.id) await replyComposer.flush("project_message_comment", d.comment.id);
      if (d.comment) setActiveThread((a) => a ? { ...a, comments: [...(a.comments ?? []), { id: d.comment.id, body: d.comment.body, created_at: d.comment.created_at }] } : a);
      setReloadKey((k) => k + 1);
      onCommunicationActivity?.();
    } else {
      showToast("error", "Couldn't post that reply. Please try again.");
    }
  }, [activeThread, reply, replyComposer, onCommunicationActivity, showToast]);

  const input = "w-full rounded-lg border border-sand px-2 py-1.5 text-[12px] text-espresso outline-none bg-white";
  const unreadTotal = convs.reduce((n, c) => n + c.unread, 0);
  const hasNewComments = notifs.some((n) => !n.read);

  // A topic or a reply posted since you last opened General, by someone else.
  const newGeneralCount = useMemo(() => {
    if (!lastSeenGeneral) return 0;
    let n = 0;
    for (const t of threads) {
      if (t.author_id !== currentUserId && t.created_at > lastSeenGeneral) n += 1;
      for (const c of t.comments ?? []) {
        if (c.author_id !== currentUserId && c.created_at > lastSeenGeneral) n += 1;
      }
    }
    return n;
  }, [threads, lastSeenGeneral, currentUserId]);

  // Anything at all worth looking at, for the header cue.
  const hasAnythingNew = unreadTotal > 0 || hasNewComments || newGeneralCount > 0;

  const panel = (
    <div
      className={`rounded-xl border border-amber/30 bg-amber-soft/25 shadow-sm flex flex-col overflow-hidden ${
        expanded ? "h-[80vh] bg-white" : "h-[520px]"
      }`}
    >
      <div className="flex items-center justify-between gap-2 px-3 py-2.5 border-b border-amber/20 bg-amber-soft/50">
        <h3 className="flex items-center gap-1.5 text-xs font-bold text-espresso uppercase tracking-wide">
          Messages
          {hasAnythingNew && (
            <span className="relative flex h-2 w-2" title="New messages">
              {/* Ping ring plus a solid centre: the pulse draws the eye, the
                  dot stays legible once it fades. */}
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-terracotta opacity-75" />
              <span className="relative inline-flex h-2 w-2 rounded-full bg-terracotta" />
            </span>
          )}
        </h3>
        <div className="flex items-center gap-1.5 shrink-0">
          {/* Admin lives up here rather than in the row below \u2014 that row
              already holds three tabs at a width sized for three, and a
              fourth just for moderators made every one of them cramped for
              everyone else. It's still one click away, just not competing
              for the same space. */}
          {canModerate && (
            <button
              type="button"
              onClick={() => { setTab("admin"); setActiveThread(null); setActiveConv(null); setActiveAdminConv(null); setComposingChat(false); setViewingArchivedConvs(false); }}
              title="Admin \u2014 review private conversations"
              className={`rounded-md px-2 py-1 text-[10px] font-semibold transition-colors ${tab === "admin" ? "bg-amber-soft text-amber border border-amber/30" : "bg-stone/10 text-stone hover:bg-stone/20"}`}
            >
              Admin
            </button>
          )}
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            title={expanded ? "Close" : "Expand"}
            aria-label={expanded ? "Close expanded messages" : "Expand messages"}
            className="text-[12px] leading-none text-bark hover:text-espresso transition-colors px-1"
          >
            {expanded ? "\u2715" : "\u2922"}
          </button>
        </div>
      </div>
      <div className="flex items-center gap-1 px-2 pt-2">
        {([
          ["general", "General"],
          ["personal", "Personal"],
          ["comments", "Comments"],
        ] as [Tab, string][]).map(([k, label]) => (
          <button key={k} type="button" onClick={() => { setTab(k); setActiveThread(null); setActiveConv(null); setActiveAdminConv(null); setComposingChat(false); setViewingArchivedConvs(false); }}
            className={`flex-1 rounded-md px-1.5 py-1 text-[10px] font-semibold transition-colors ${tab === k ? "bg-amber-soft text-amber border border-amber/30" : "bg-stone/10 text-stone hover:bg-stone/20"}`}>
            {label}
            {k === "general" && newGeneralCount > 0 && <span className="ml-1 inline-flex items-center justify-center min-w-[14px] h-[14px] px-1 rounded-full bg-terracotta text-white text-[8px] align-middle animate-pulse">{newGeneralCount}</span>}
            {k === "personal" && unreadTotal > 0 && <span className="ml-1 inline-flex items-center justify-center min-w-[14px] h-[14px] px-1 rounded-full bg-terracotta text-white text-[8px] align-middle animate-pulse">{unreadTotal}</span>}
            {k === "comments" && hasNewComments && <span className="ml-1 inline-block h-1.5 w-1.5 rounded-full bg-terracotta align-middle animate-pulse" />}
          </button>
        ))}
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto p-2">
        {/* ── Comments ── */}
        {tab === "comments" ? (
          notifs.length === 0 ? <p className="text-[12px] text-walnut px-1 pt-2">No notifications yet.</p> : (
            <div className="space-y-1.5">
              {notifs.map((n) => (
                <div key={n.id} className={`rounded-lg border px-2.5 py-2 text-[12px] ${n.read ? "border-sand bg-white text-walnut" : "border-terracotta/30 bg-terracotta-soft/30 text-espresso"}`}>
                  <p className="leading-snug">{n.content}</p>
                  <p className="mt-0.5 text-[10px] text-bark">{ago(n.created_at)} ago</p>
                </div>
              ))}
            </div>
          )
        ) : tab === "general" ? (
          /* ── General ── */
          activeThread ? (
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <button type="button" onClick={() => setActiveThread(null)} className="text-[10px] font-semibold text-slate-blue hover:underline">← Back</button>
                <span className="flex items-center gap-2">
                  {activeThread.author_id === currentUserId && !editingTopic && (
                    <button
                      type="button"
                      onClick={() => {
                        setEditingTopic(true);
                        setEditTopicTitle(activeThread.title || "");
                        setEditTopicBody(activeThread.body || "");
                      }}
                      className="text-[10px] font-semibold text-slate-blue hover:underline"
                    >
                      Edit
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void setThreadArchived(activeThread, true)}
                    disabled={busyThread === activeThread.id}
                    title="File this out of the list. It stays readable in Archived."
                    className="text-[10px] font-semibold text-bark hover:text-espresso transition-colors disabled:opacity-50"
                  >
                    Archive
                  </button>
                  <button
                    type="button"
                    onClick={() => void trashThread(activeThread)}
                    disabled={busyThread === activeThread.id}
                    className="text-[10px] font-semibold text-bark hover:text-terracotta transition-colors disabled:opacity-50"
                  >
                    Trash
                  </button>
                </span>
              </div>
              <div className="rounded-lg border border-sand bg-cream/40 p-2.5">
                {editingTopic ? (
                  <div className="space-y-1.5">
                    <input value={editTopicTitle} onChange={(e) => setEditTopicTitle(e.target.value)} placeholder="Topic title" className={input} autoFocus />
                    <textarea value={editTopicBody} onChange={(e) => setEditTopicBody(e.target.value)} rows={3} className={`${input} resize-none w-full`} />
                    <div className="flex gap-1.5">
                      <button
                        type="button"
                        onClick={() => void saveTopicEdit()}
                        disabled={!editTopicTitle.trim() || !editTopicBody.trim()}
                        className="px-2.5 py-1 rounded-lg bg-amber-soft text-amber text-[10px] font-semibold border border-amber/30 hover:bg-amber/20 disabled:opacity-50"
                      >
                        Save
                      </button>
                      <button type="button" onClick={() => setEditingTopic(false)} className="px-2.5 py-1 rounded-lg bg-stone/10 text-stone text-[10px] font-semibold hover:bg-stone/20">
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <p className="text-[12px] font-bold text-espresso">{activeThread.title || "Untitled"}</p>
                    {activeThread.body && <p className="mt-1 text-[11px] text-espresso whitespace-pre-wrap">{linkifyText(activeThread.body, mentionNames)}</p>}
                    <AttachmentList attachments={activeThread.attachments} />
                    <p className="mt-1 text-[10px] text-bark">
                      {threadPlace(activeThread)} · {ago(activeThread.created_at)} ago
                      {activeThread.edited_at && <span className="italic text-stone"> · edited</span>}
                    </p>
                  </>
                )}
              </div>
              {(activeThread.comments ?? []).map((c) => (
                <div key={c.id} className="flex gap-1.5">
                  <Avatar member={c.author_id ? memberById.get(c.author_id) : undefined} name={c.author} size={20} />
                  <div className="flex-1 min-w-0 rounded-lg border border-sand bg-white px-2.5 py-1.5">
                    {editingComment === c.id ? (
                      <div className="space-y-1.5">
                        <textarea
                          value={editCommentText}
                          onChange={(e) => setEditCommentText(e.target.value)}
                          rows={3}
                          autoFocus
                          className={`${input} resize-none w-full`}
                        />
                        <div className="flex gap-1.5">
                          <button
                            type="button"
                            onClick={() => void saveCommentEdit(activeThread.id, c.id)}
                            disabled={!editCommentText.trim()}
                            className="px-2.5 py-1 rounded-lg bg-amber-soft text-amber text-[10px] font-semibold border border-amber/30 hover:bg-amber/20 disabled:opacity-50"
                          >
                            Save
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditingComment(null)}
                            className="px-2.5 py-1 rounded-lg bg-stone/10 text-stone text-[10px] font-semibold hover:bg-stone/20"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <p className="text-[11px] text-espresso whitespace-pre-wrap">{linkifyText(c.body, mentionNames)}</p>
                        <AttachmentList attachments={c.attachments} />
                        <p className="mt-0.5 flex items-center gap-1.5 text-[10px] text-bark">
                          <span>
                            {c.author ? `${c.author} · ` : ""}{ago(c.created_at)} ago
                            {c.edited_at && <span className="italic text-stone"> · edited</span>}
                          </span>
                          {c.author_id === currentUserId && (
                            <button
                              type="button"
                              onClick={() => {
                                setEditingComment(c.id);
                                setEditCommentText(c.body);
                              }}
                              className="font-semibold text-slate-blue hover:underline"
                            >
                              Edit
                            </button>
                          )}
                        </p>
                      </>
                    )}
                  </div>
                </div>
              ))}
              <AttachmentPicker composer={replyComposer} />
              <div className="flex items-end gap-1.5 pt-1">
                <div className="relative flex-1">
                  {mentionFor === "reply" && mentionMatches.length > 0 && (
                    <div className="absolute bottom-full mb-1 left-0 right-0 z-10 rounded-lg border border-sand bg-white shadow-sm overflow-hidden">
                      {mentionMatches.map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => applyMention(reply, m, setReply)}
                          className="w-full text-left px-2.5 py-1.5 text-[11px] text-espresso hover:bg-cream transition-colors"
                        >
                          {nameOf(m)}
                        </button>
                      ))}
                    </div>
                  )}
                  <textarea
                    value={reply}
                    onChange={(e) => { setReply(e.target.value); onMentionInput(e.target.value, "reply"); }}
                    rows={2}
                    placeholder="Reply… (@name to tag)"
                    className={`${input} resize-none w-full`}
                  />
                </div>
                <button type="button" onClick={() => void submitReply()} disabled={!reply.trim() && !replyComposer.hasAttachment} className="px-2.5 py-1.5 rounded-lg bg-amber-soft text-amber text-[11px] font-semibold border border-amber/30 hover:bg-amber/20 disabled:opacity-50 shrink-0">Send</button>
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              {composingTopic ? (
                <div className="rounded-lg border border-sand bg-cream/40 p-2.5 space-y-1.5">
                  {boards.length > 1 && (
                    <select
                      value={topicBoard}
                      onChange={(e) => setTopicBoard(e.target.value)}
                      className="w-full rounded-lg border border-sand px-2 py-1 text-[11px] text-espresso outline-none bg-white"
                      aria-label="Post to"
                    >
                      {boards.map((b) => (
                        <option key={b.id ?? "agency"} value={b.id ?? ""}>
                          Post to: {b.name}
                        </option>
                      ))}
                    </select>
                  )}
                  <input value={topicTitle} onChange={(e) => setTopicTitle(e.target.value)} placeholder="Topic title" className={input} autoFocus />
                  <div className="relative">
                    {mentionFor === "topic" && mentionMatches.length > 0 && (
                      <div className="absolute bottom-full mb-1 left-0 right-0 z-10 rounded-lg border border-sand bg-white shadow-sm overflow-hidden">
                        {mentionMatches.map((m) => (
                          <button
                            key={m.id}
                            type="button"
                            onClick={() => applyMention(topicBody, m, setTopicBody)}
                            className="w-full text-left px-2.5 py-1.5 text-[11px] text-espresso hover:bg-cream transition-colors"
                          >
                            {nameOf(m)}
                          </button>
                        ))}
                      </div>
                    )}
                    <textarea
                      value={topicBody}
                      onChange={(e) => { setTopicBody(e.target.value); onMentionInput(e.target.value, "topic"); }}
                      rows={3}
                      placeholder="What is this about? (@name to tag)"
                      className={`${input} resize-none w-full`}
                    />
                  </div>
                  <AttachmentPicker composer={topicComposer} disabled={sending} />
                  <div className="flex gap-1.5">
                    <button
                      type="button"
                      onClick={() => void createTopic()}
                      disabled={sending || !topicTitle.trim() || (!topicBody.trim() && !topicComposer.hasAttachment)}
                      className="px-2.5 py-1.5 rounded-lg bg-amber-soft text-amber text-[11px] font-semibold border border-amber/30 hover:bg-amber/20 disabled:opacity-50"
                    >
                      Post
                    </button>
                    <button type="button" onClick={() => setComposingTopic(false)} className="px-2.5 py-1.5 rounded-lg bg-stone/10 text-stone text-[11px] font-semibold hover:bg-stone/20">
                      Cancel
                    </button>
                  </div>
                </div>
              ) : generalOpen && (
                <button
                  type="button"
                  onClick={() => setComposingTopic(true)}
                  className="w-full px-2.5 py-1.5 rounded-lg bg-amber-soft text-amber text-[11px] font-semibold border border-amber/30 hover:bg-amber/20 transition-colors disabled:opacity-50"
                >
                  + New topic
                </button>
              )}

              {/* Stacked, not side by side: the select is as wide as its
                  longest topic title, which in this column left the search box
                  a few pixels wide. */}
              <div className="space-y-1.5">
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search topics…"
                  className={`${input} w-full`}
                />
                <select value={projectFilter} onChange={(e) => setProjectFilter(e.target.value)} className={`${input} w-full`}>
                  <option value="all">All topics</option>
                  {topicTitles.map((t) => (
                    <option key={t} value={t}>{t}</option>
                  ))}
                  {/* Stays in the list while it's the active selection even at
                      zero items — otherwise unarchiving the last one removes
                      this option out from under the <select>'s current value,
                      and the browser silently falls back to displaying "All
                      topics" while the panel is actually still filtered to
                      __archived, stuck showing "Nothing archived." */}
                  {(archived.length > 0 || projectFilter === "__archived") && (
                    <option value="__archived">Archived ({archived.length})</option>
                  )}
                  {canSeeTrash && <option value="__trash">Trash ({trashed.length})</option>}
                </select>
              </div>

              {projectFilter === "__archived" ? (
                archived.length === 0 ? (
                  <p className="text-[12px] text-walnut px-1">Nothing archived.</p>
                ) : (
                  archived.map((t) => (
                    <div key={t.id} className="rounded-lg border border-sand bg-parchment/30 px-2.5 py-2">
                      <p className="text-[12px] font-semibold text-espresso truncate">{t.title || "Untitled"}</p>
                      {t.body && <p className="text-[11px] text-walnut line-clamp-2 whitespace-pre-wrap">{t.body}</p>}
                      <div className="mt-1 flex items-center justify-between gap-2">
                        <span className="text-[10px] text-bark truncate">archived</span>
                        <button
                          type="button"
                          onClick={() => void setThreadArchived(t, false)}
                          disabled={busyThread === t.id}
                          className="shrink-0 px-2 py-0.5 rounded-lg bg-stone/10 text-stone text-[10px] font-semibold hover:bg-stone/20 disabled:opacity-50"
                        >
                          Unarchive
                        </button>
                      </div>
                    </div>
                  ))
                )
              ) : projectFilter === "__trash" ? (
                trashed.length === 0 ? (
                  <p className="text-[12px] text-walnut px-1">Nothing in the trash.</p>
                ) : (
                  trashed.map((t) => (
                    <div key={t.id} className="rounded-lg border border-sand bg-parchment/30 px-2.5 py-2">
                      <p className="text-[12px] font-semibold text-espresso truncate">{t.title || "Untitled"}</p>
                      {t.body && <p className="text-[11px] text-walnut line-clamp-2 whitespace-pre-wrap">{t.body}</p>}
                      <div className="mt-1 flex items-center justify-between gap-2">
                        <span className="text-[10px] text-bark truncate">
                          {projectName.get(t.project_id) ?? "Project"} · trashed
                        </span>
                        <button
                          type="button"
                          onClick={() => void restoreThread(t)}
                          disabled={busyThread === t.id}
                          className="shrink-0 px-2 py-0.5 rounded-lg bg-stone/10 text-stone text-[10px] font-semibold hover:bg-stone/20 disabled:opacity-50"
                        >
                          Restore
                        </button>
                      </div>
                    </div>
                  ))
                )
              ) : gLoading ? <p className="text-[12px] text-stone px-1">Loading…</p> : threads.length === 0 ? <p className="text-[12px] text-walnut px-1">No threads yet.</p> : visibleThreads.length === 0 ? <p className="text-[12px] text-walnut px-1">Nothing matches that.</p> : (
                visibleThreads.map((t) => (
                  <button key={t.id} type="button" onClick={() => setActiveThread(t)} className="w-full text-left rounded-lg border border-sand bg-white px-2.5 py-2 hover:bg-cream transition-colors">
                    <span className="flex items-start justify-between gap-2">
                      <span className="text-[12px] font-semibold text-espresso truncate">{t.title || "Untitled"}</span>
                      <span className="flex items-center gap-1 shrink-0">
                        {/* Who is in this conversation, at a glance. */}
                        <span className="flex -space-x-1">
                          {participantsOf(t).slice(0, 3).map((id) => (
                            <Avatar
                              key={id}
                              member={memberById.get(id)}
                              name={(t.comments ?? []).find((c) => c.author_id === id)?.author}
                              size={16}
                            />
                          ))}
                        </span>
                        {t.comment_count > 0 && <span className="text-[10px] text-stone">{t.comment_count}</span>}
                      </span>
                    </span>
                    {t.body && <span className="block text-[11px] text-walnut truncate">{t.body}</span>}
                    <span className="block text-[10px] text-bark truncate">{threadPlace(t)} · {ago(t.created_at)} ago</span>
                  </button>
                ))
              )}
            </div>
          )
        ) : tab === "admin" ? (
          /* ── Admin: read-only oversight of every private conversation ── */
          activeAdminConv ? (
            <div className="flex flex-col gap-2 h-full">
              <div className="flex items-center gap-2">
                <button type="button" onClick={() => setActiveAdminConv(null)} className="text-[10px] font-semibold text-slate-blue hover:underline">← Back</button>
                <span className="flex items-center gap-1.5 min-w-0 text-[12px] font-bold text-espresso truncate">
                  {activeAdminConv.is_group && "👥 "}{activeAdminConv.title}
                </span>
              </div>
              <div className="flex-1 min-h-0 overflow-y-auto space-y-1.5 pr-0.5">
                {adminDetailLoading ? (
                  <p className="text-[11px] text-stone">Loading…</p>
                ) : !adminDetail || adminDetail.messages.length === 0 ? (
                  <p className="text-[11px] text-walnut">No messages yet.</p>
                ) : (
                  adminDetail.messages.map((m) => (
                    <div key={m.id} className="flex items-start gap-1.5">
                      <Avatar member={asMember(m.sender_id, m.sender_name, adminMemberById.get(m.sender_id)?.avatar_url ?? null)} size={20} />
                      <div className="max-w-[85%] rounded-lg px-2.5 py-1.5 text-[11px] bg-parchment text-espresso">
                        <p className="text-[9px] font-semibold opacity-70 mb-0.5">{m.sender_name}</p>
                        <p className="whitespace-pre-wrap">{linkifyText(m.body, mentionNames)}</p>
                        <AttachmentList attachments={m.attachments} />
                        <p className="mt-0.5 text-[9px] text-bark">
                          {ago(m.created_at)} ago
                          {m.edited_at && <span className="italic text-stone"> · edited</span>}
                        </p>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              <div className="rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-2 text-[10px] text-amber-600">
                Private conversations between team members. Opening one doesn&apos;t mark it read
                for the people in it, and nothing is posted on your behalf.
              </div>
              <input
                value={adminSearch}
                onChange={(e) => setAdminSearch(e.target.value)}
                placeholder="Search people or messages…"
                className={`${input} w-full`}
              />
              {adminLoading ? (
                <p className="text-[12px] text-stone px-1">Loading…</p>
              ) : visibleAdminConvs.length === 0 ? (
                <p className="text-[12px] text-walnut px-1">{adminConvs.length === 0 ? "No conversations yet." : "Nothing matches that."}</p>
              ) : (
                visibleAdminConvs.map((c) => (
                  <button key={c.id} type="button" onClick={() => void openAdminConv(c)} className="w-full text-left rounded-lg border border-sand bg-white px-2.5 py-2 hover:bg-cream transition-colors">
                    <span className="flex items-center justify-between gap-2">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="flex -space-x-1 shrink-0">
                          {c.members.slice(0, 3).map((m) => (
                            <Avatar key={m.id} member={asMember(m.id, m.name, null)} size={18} />
                          ))}
                        </span>
                        <span className="text-[12px] font-semibold text-espresso truncate">{c.is_group ? "👥 " : ""}{c.title}</span>
                      </span>
                      {c.message_count > 0 && <span className="text-[10px] text-stone shrink-0">{c.message_count}</span>}
                    </span>
                    {c.last_message && <span className="block text-[11px] text-walnut truncate">{splitReplyQuote(c.last_message.body).text}</span>}
                    <span className="block text-[10px] text-bark truncate">{c.last_message ? `${ago(c.last_message.created_at)} ago` : "no messages"}</span>
                  </button>
                ))
              )}
            </div>
          )
        ) : (
          /* ── Personal ── */
          activeConv ? (
            <div className="flex flex-col gap-2 h-full">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-2 min-w-0">
                  <button type="button" onClick={() => { setActiveConv(null); setViewingArchivedConvs(activeConv.archived); void loadConvs(); }} className="shrink-0 text-[10px] font-semibold text-slate-blue hover:underline">← Back</button>
                  <span className="text-[12px] font-bold text-espresso truncate">{activeConv.title}</span>
                </span>
                <span className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => void setConvArchived(activeConv, !activeConv.archived)}
                    disabled={busyConv === activeConv.id}
                    title={activeConv.archived ? "Bring this back into your active list." : "File this out of your list. It stays readable in Archived."}
                    className="text-[10px] font-semibold text-bark hover:text-espresso transition-colors disabled:opacity-50"
                  >
                    {activeConv.archived ? "Unarchive" : "Archive"}
                  </button>
                  <button
                    type="button"
                    onClick={() => void deleteConv(activeConv)}
                    disabled={busyConv === activeConv.id}
                    className="text-[10px] font-semibold text-bark hover:text-terracotta transition-colors disabled:opacity-50"
                  >
                    Delete
                  </button>
                </span>
              </div>
              <div className="flex-1 min-h-0 overflow-y-auto space-y-1.5 pr-0.5">
                {dms.length === 0 && <p className="text-[11px] text-walnut">No messages yet — say hi.</p>}
                {dms.map((m) => (
                  <div key={m.id} className={`flex items-end gap-1.5 ${m.mine ? "flex-row-reverse" : ""}`}>
                    {!m.mine && (
                      <Avatar member={memberById.get(m.sender_id ?? "") ?? asMember(m.sender_id ?? "", m.sender_name, activeConv.members.find((p) => p.id === m.sender_id)?.avatar_url ?? null)} size={20} />
                    )}
                    <div className={`max-w-[85%] rounded-lg px-2.5 py-1.5 text-[11px] ${m.mine ? "bg-amber-soft text-espresso border border-amber/20" : "bg-parchment text-espresso"}`}>
                      {activeConv.is_group && !m.mine && <p className="text-[9px] font-semibold opacity-70 mb-0.5">{m.sender_name}</p>}
                      {editingDm === m.id ? (
                        <div className="space-y-1.5">
                          <textarea
                            value={editDmText}
                            onChange={(e) => setEditDmText(e.target.value)}
                            rows={2}
                            autoFocus
                            className="w-full resize-none rounded-lg border border-sand px-2 py-1.5 text-[11px] text-espresso outline-none bg-white"
                          />
                          <div className="flex gap-1.5">
                            <button
                              type="button"
                              onClick={() => void saveDmEdit(m.id)}
                              disabled={!editDmText.trim()}
                              className="px-2.5 py-1 rounded-lg bg-amber-soft text-amber text-[10px] font-semibold border border-amber/30 hover:bg-amber/20 disabled:opacity-50"
                            >
                              Save
                            </button>
                            <button type="button" onClick={() => setEditingDm(null)} className="px-2.5 py-1 rounded-lg bg-stone/10 text-stone text-[10px] font-semibold hover:bg-stone/20">
                              Cancel
                            </button>
                          </div>
                        </div>
                      ) : (() => {
                        const { quote, text } = splitReplyQuote(m.body);
                        return (
                        <>
                          {quote && (
                            <div className="mb-1 border-l-2 border-slate-blue/40 pl-1.5 text-[10px] text-bark">
                              <span className="font-semibold">{quote.name}</span>
                              <p className="line-clamp-2">{quote.text}</p>
                            </div>
                          )}
                          <p className="whitespace-pre-wrap">{linkifyText(text, mentionNames)}</p>
                          <AttachmentList attachments={m.attachments} />
                          <p className="mt-0.5 flex items-center gap-1.5 text-[9px] text-bark">
                            <span>
                              {ago(m.created_at)} ago
                              {m.edited_at && <span className="italic text-stone"> · edited</span>}
                            </span>
                            <button
                              type="button"
                              onClick={() => {
                                setReplyingTo(m);
                                dmInputRef.current?.focus();
                              }}
                              className="font-semibold text-slate-blue hover:underline"
                            >
                              Reply
                            </button>
                            {m.mine && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setEditingDm(m.id);
                                    setEditDmText(text);
                                  }}
                                  className="font-semibold text-slate-blue hover:underline"
                                >
                                  Edit
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void deleteDm(m.id)}
                                  disabled={busyDm === m.id}
                                  className="font-semibold text-bark hover:text-terracotta transition-colors disabled:opacity-50"
                                >
                                  Delete
                                </button>
                              </>
                            )}
                          </p>
                        </>
                        );
                      })()}
                    </div>
                  </div>
                ))}
                <div ref={dmEndRef} />
              </div>
              <AttachmentPicker composer={dmComposer} disabled={sending} />
              {replyingTo && (
                <div className="flex items-center justify-between gap-2 rounded-lg border-l-2 border-slate-blue/40 bg-parchment px-2 py-1 text-[10px] text-bark">
                  <span className="truncate">
                    Replying to <span className="font-semibold">{replyingTo.mine ? "yourself" : replyingTo.sender_name}</span>: {splitReplyQuote(replyingTo.body).text}
                  </span>
                  <button type="button" onClick={() => setReplyingTo(null)} className="shrink-0 font-semibold text-bark hover:text-espresso" title="Cancel reply">
                    ✕
                  </button>
                </div>
              )}
              <div className="relative flex items-end gap-1.5">
                {mentionFor === "dm" && dmMentionMatches.length > 0 && (
                  <div className="absolute bottom-full mb-1 left-0 right-0 z-10 rounded-lg border border-sand bg-white shadow-sm overflow-hidden">
                    {dmMentionMatches.map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => applyMention(dmText, m, setDmText)}
                        className="w-full text-left px-2.5 py-1.5 text-[11px] text-espresso hover:bg-cream transition-colors"
                      >
                        {nameOf(m)}
                      </button>
                    ))}
                  </div>
                )}
                <textarea
                  ref={dmInputRef}
                  value={dmText}
                  onChange={(e) => { setDmText(e.target.value); onMentionInput(e.target.value, "dm"); }}
                  onKeyDown={(e) => {
                    if (e.key === "Escape" && replyingTo) { setReplyingTo(null); return; }
                    if (e.key === "Enter" && !e.shiftKey && mentionFor !== "dm") { e.preventDefault(); void sendDm(); }
                  }}
                  rows={1}
                  placeholder="Message… (@name to tag)"
                  className={`${input} resize-none flex-1`}
                />
                <button type="button" onClick={() => void sendDm()} disabled={sending || (!dmText.trim() && !dmComposer.hasAttachment)} className="px-2.5 py-1.5 rounded-lg bg-amber-soft text-amber text-[11px] font-semibold border border-amber/30 hover:bg-amber/20 disabled:opacity-50 shrink-0">Send</button>
              </div>
            </div>
          ) : composingChat ? (
            <div className="space-y-2">
              <button type="button" onClick={() => { setComposingChat(false); setPicked(new Set()); }} className="text-[10px] font-semibold text-slate-blue hover:underline">← Back</button>
              <p className="text-[10px] font-semibold text-walnut uppercase tracking-wide">Pick people</p>
              <div className="space-y-0.5 max-h-40 overflow-y-auto rounded-lg border border-sand p-1.5">
                {team.map((m) => (
                  <label key={m.id} className="flex items-center gap-2 py-0.5 px-1 text-[12px] text-espresso cursor-pointer hover:bg-cream rounded">
                    <input type="checkbox" className="accent-sage" checked={picked.has(m.id)} onChange={(e) => setPicked((prev) => { const s = new Set(prev); if (e.target.checked) s.add(m.id); else s.delete(m.id); return s; })} />
                    {nameOf(m)}
                  </label>
                ))}
              </div>
              {picked.size > 1 && <input value={groupTitle} onChange={(e) => setGroupTitle(e.target.value)} placeholder="Group name (optional)" className={input} />}
              <button type="button" onClick={() => void startChat()} disabled={sending || picked.size === 0} className="w-full px-3 py-1.5 rounded-lg bg-amber-soft text-amber text-[12px] font-semibold border border-amber/30 hover:bg-amber/20 disabled:opacity-50">{picked.size > 1 ? "Start group chat" : "Start chat"}</button>
            </div>
          ) : viewingArchivedConvs ? (
            <div className="space-y-2">
              <button type="button" onClick={() => setViewingArchivedConvs(false)} className="text-[10px] font-semibold text-slate-blue hover:underline">← Back</button>
              {archivedConvs.length === 0 ? (
                <p className="text-[12px] text-walnut px-1">Nothing archived.</p>
              ) : (
                archivedConvs.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => void openConv(c)}
                    className="w-full text-left rounded-lg border border-sand bg-parchment/30 px-2.5 py-2 hover:bg-cream transition-colors"
                  >
                    <span className="flex items-center gap-1.5">
                      <span className="flex -space-x-1 shrink-0">
                        {c.members
                          .filter((m) => m.id !== currentUserId)
                          .slice(0, 3)
                          .map((m) => (
                            <Avatar key={m.id} member={memberById.get(m.id)} name={m.name} size={18} />
                          ))}
                      </span>
                      <span className="text-[12px] font-semibold text-espresso truncate">{c.is_group ? "👥 " : ""}{c.title}</span>
                    </span>
                    {c.last_message && <span className="block text-[11px] text-walnut truncate">{c.last_message.mine ? "You: " : ""}{splitReplyQuote(c.last_message.body).text}</span>}
                    <span className="block text-[10px] text-bark truncate">archived</span>
                  </button>
                ))
              )}
            </div>
          ) : (
            <div className="space-y-2">
              <div className="flex items-center gap-1.5">
                <button type="button" onClick={() => setComposingChat(true)} className="flex-1 rounded-lg border border-dashed border-sand py-1.5 text-[11px] font-semibold text-walnut hover:bg-cream transition-colors">+ New message</button>
                {archivedConvs.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setViewingArchivedConvs(true)}
                    className="shrink-0 px-2.5 py-1.5 rounded-lg bg-stone/10 text-stone text-[11px] font-semibold hover:bg-stone/20 transition-colors"
                  >
                    Archived ({archivedConvs.length})
                  </button>
                )}
              </div>
              {convs.length === 0 ? <p className="text-[12px] text-walnut px-1">No conversations yet.</p> : (
                convs.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => void openConv(c)}
                    className={`w-full text-left rounded-lg border px-2.5 py-2 transition-colors ${
                      c.unread > 0 ? "border-terracotta/30 bg-terracotta-soft/30 hover:bg-terracotta-soft/50" : "border-sand bg-white hover:bg-cream"
                    }`}
                  >
                    <span className="flex items-center justify-between gap-2">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="flex -space-x-1 shrink-0">
                          {c.members
                            .filter((m) => m.id !== currentUserId)
                            .slice(0, 3)
                            .map((m) => (
                              // memberById only holds VAs and admins (/api/team-members), so
                              // anyone else in the chat gets their photo from the conversation itself.
                              <Avatar key={m.id} member={memberById.get(m.id) ?? asMember(m.id, m.name, m.avatar_url ?? null)} size={18} />
                            ))}
                        </span>
                        <span className="text-[12px] font-semibold text-espresso truncate">{c.is_group ? "👥 " : ""}{c.title}</span>
                      </span>
                      {c.unread > 0 && <span className="shrink-0 inline-flex items-center justify-center min-w-[16px] h-4 px-1 rounded-full bg-terracotta text-white text-[9px]">{c.unread}</span>}
                    </span>
                    {c.last_message && (
                      <span className={`block text-[11px] truncate ${c.unread > 0 ? "text-espresso font-medium" : "text-walnut"}`}>
                        {c.last_message.mine ? "You: " : ""}{splitReplyQuote(c.last_message.body).text}
                      </span>
                    )}
                    {c.last_message && <span className="block text-[10px] text-bark">{ago(c.last_message.created_at)} ago</span>}
                  </button>
                ))
              )}
            </div>
          )
        )}
      </div>
    </div>
  );

  if (!expanded) return panel;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-ink/30 p-4"
      onClick={() => setExpanded(false)}
    >
      <div className="w-full max-w-3xl" onClick={(e) => e.stopPropagation()}>
        {panel}
      </div>
    </div>
  );
}
