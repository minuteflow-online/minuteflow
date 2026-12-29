"use client";

import { Fragment, useEffect, useState, useCallback } from "react";
import { createClient } from "@/lib/supabase/client";
import type { Profile } from "@/types/database";
import VaBroadcastsPortalTab from "@/components/VaBroadcastsPortalTab";
import VAProfileTab from "@/components/VAProfileTab";
import MyClientPosts from "@/components/MyClientPosts";
import MyClientRequests from "@/components/MyClientRequests";
import { normalizeByDateValue, isFixedPeriodRate, formatPayMoney, type ByDateValue } from "@/lib/payroll";
import { useUrlTab } from "@/hooks/useUrlTab";
import { hasModerationAccess, canReviewBugReports } from "@/lib/financialAccess";
import ReportIssueModal, {
  BugIcon,
  REPORT_STATUS_LABEL,
  REPORT_TYPE_LABEL,
  REPORT_URGENCY_LABEL,
  REPORT_URGENCY_STYLES,
  type ReportType,
  type ReportUrgency,
} from "@/components/ReportIssueModal";
import BugReportNotes from "@/components/BugReportNotes";
import ScreenshotLightbox from "@/components/ScreenshotLightbox";
import BugReportTagEditor from "@/components/BugReportTagEditor";
import { useOrgTimezone } from "@/hooks/useOrgTimezone";
import { PhoneDrawerBackdrop, PhoneMenuButton, phoneDrawerClass } from "@/components/PhoneSideMenu";
import { useToast } from "@/contexts/ToastProvider";

// ─── Types ───────────────────────────────────────────────────

type PortalTab = "profile" | "onboarding" | "sops" | "jobs" | "requests" | "paystubs" | "feedback" | "trainings" | "memos" | "coaching_notes" | "reviews" | "tokens" | "change_password" | "bug_reports";

type RequestType = "time_off" | "schedule_change" | "pay_question" | "general";
type RequestStatus = "pending" | "approved" | "denied" | "noted";

interface VaResource {
  id: string;
  type: string;
  title: string;
  content: string | null;
  url: string | null;
  sort_order: number;
  created_at: string;
}

interface VaRequest {
  id: number;
  user_id: string;
  type: RequestType;
  subject: string;
  message: string;
  start_date: string | null;
  end_date: string | null;
  status: RequestStatus;
  admin_notes: string | null;
  reviewed_at: string | null;
  created_at: string;
  requester_name?: string;
}

// ─── Sidebar Tab Config ──────────────────────────────────────

const PORTAL_TABS: { id: PortalTab; label: string; icon: React.ReactNode }[] = [
  {
    id: "profile",
    label: "My Profile",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d="M20 21v-2a4 4 0 00-4-4H8a4 4 0 00-4 4v2" />
        <circle cx="12" cy="7" r="4" />
      </svg>
    ),
  },
  {
    id: "onboarding",
    label: "Start Here",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d="M12 2L2 7l10 5 10-5-10-5z" />
        <path d="M2 17l10 5 10-5" />
        <path d="M2 12l10 5 10-5" />
      </svg>
    ),
  },
  {
    id: "sops",
    label: "SOPs",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z" />
        <polyline points="14 2 14 8 20 8" />
        <line x1="16" y1="13" x2="8" y2="13" />
        <line x1="16" y1="17" x2="8" y2="17" />
        <polyline points="10 9 9 9 8 9" />
      </svg>
    ),
  },
  {
    id: "jobs",
    label: "Job Postings",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <rect x="2" y="7" width="20" height="14" rx="2" />
        <path d="M16 7V5a2 2 0 00-2-2h-4a2 2 0 00-2 2v2" />
        <line x1="12" y1="12" x2="12" y2="16" />
        <line x1="10" y1="14" x2="14" y2="14" />
      </svg>
    ),
  },
  {
    id: "requests",
    label: "Requests",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d="M9 11l3 3L22 4" />
        <path d="M21 12v7a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2h11" />
      </svg>
    ),
  },
  {
    id: "paystubs",
    label: "Paystubs",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <rect x="2" y="5" width="20" height="14" rx="2" />
        <line x1="2" y1="10" x2="22" y2="10" />
      </svg>
    ),
  },
  {
    id: "feedback",
    label: "Feedback",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z" />
      </svg>
    ),
  },
  {
    id: "trainings",
    label: "Trainings",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d="M2 3h6a4 4 0 014 4v14a3 3 0 00-3-3H2z" />
        <path d="M22 3h-6a4 4 0 00-4 4v14a3 3 0 013-3h7z" />
      </svg>
    ),
  },
  {
    id: "memos",
    label: "Memos",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z" />
        <polyline points="14 2 14 8 20 8" />
        <line x1="16" y1="13" x2="8" y2="13" />
        <line x1="16" y1="17" x2="8" y2="17" />
      </svg>
    ),
  },
  {
    id: "coaching_notes",
    label: "Communication & Coaching",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d="M17 8h2a2 2 0 012 2v6a2 2 0 01-2 2h-2v4l-4-4H9a1.994 1.994 0 01-1.414-.586m0 0L11 14h4a2 2 0 002-2V6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2v4l.586-.586z" />
      </svg>
    ),
  },
  {
    id: "reviews",
    label: "Performance Reviews",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
      </svg>
    ),
  },
  {
    id: "tokens",
    label: "Tokens & Ratings",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <circle cx="12" cy="12" r="10" />
        <path d="M12 6v6l4 2" />
      </svg>
    ),
  },
  {
    id: "change_password",
    label: "Change Password",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
        <path d="M7 11V7a5 5 0 0110 0v4" />
      </svg>
    ),
  },
];

// ─── Helpers ──────────────────────────────────────────────────

const REQUEST_TYPE_LABELS: Record<RequestType, string> = {
  time_off: "Time Off",
  schedule_change: "Change Shift",
  pay_question: "Pay Question",
  general: "General Request",
};

// What the VA actually picks. "Short Day" is a partial time_off (stored with a
// time window); "Change Shift" is a schedule_change. Full time_off, pay
// question, and general map straight through.
const REQUEST_CHOICES: { key: string; label: string; type: RequestType; partial?: boolean }[] = [
  { key: "time_off", label: "Time Off", type: "time_off" },
  { key: "short_day", label: "Short Day", type: "time_off", partial: true },
  { key: "change_shift", label: "Change Shift", type: "schedule_change" },
  { key: "pay_question", label: "Pay Question", type: "pay_question" },
  { key: "general", label: "General Request", type: "general" },
];

function fmt12(t: string): string {
  const [h, m] = t.split(":").map(Number);
  const p = h >= 12 ? "pm" : "am";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return m > 0 ? `${h12}:${String(m).padStart(2, "0")}${p}` : `${h12}${p}`;
}

const STATUS_STYLES: Record<RequestStatus, { bg: string; text: string; label: string }> = {
  pending:  { bg: "bg-amber-soft",       text: "text-amber",      label: "Pending"  },
  approved: { bg: "bg-sage-soft",        text: "text-sage",       label: "Approved" },
  denied:   { bg: "bg-terracotta-soft",  text: "text-terracotta", label: "Denied"   },
  noted:    { bg: "bg-parchment",        text: "text-walnut",     label: "Noted"    },
};

function fmtDate(iso: string) {
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

// ─── Resource Card ───────────────────────────────────────────

function ResourceCard({ resource }: { resource: VaResource }) {
  const [expanded, setExpanded] = useState(false);
  const hasContent = resource.content && resource.content.trim().length > 0;
  const contentPreview = hasContent && resource.content!.length > 200
    ? resource.content!.slice(0, 200) + "..."
    : resource.content;

  return (
    <div className="rounded-xl border border-sand bg-white p-5 shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="flex-1 min-w-0">
          <h3 className="text-sm font-semibold text-espresso">{resource.title}</h3>
          {hasContent && (
            <div className="mt-2">
              <p className="text-xs text-bark leading-relaxed whitespace-pre-wrap">
                {expanded ? resource.content : contentPreview}
              </p>
              {resource.content!.length > 200 && (
                <button
                  onClick={() => setExpanded(!expanded)}
                  className="mt-1 text-[11px] text-terracotta hover:underline cursor-pointer"
                >
                  {expanded ? "Show less" : "Read more"}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
      {resource.url && (
        <a
          href={resource.url}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-3 inline-flex items-center gap-1.5 text-xs font-medium text-terracotta hover:underline"
        >
          <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6" />
            <polyline points="15 3 21 3 21 9" />
            <line x1="10" y1="14" x2="21" y2="3" />
          </svg>
          Open Link
        </a>
      )}
    </div>
  );
}

// ─── Empty State ─────────────────────────────────────────────

function EmptyState({ label }: { label: string }) {
  return (
    <div className="flex flex-col items-center justify-center py-16 text-center">
      <div className="mb-3 h-12 w-12 rounded-full bg-parchment flex items-center justify-center">
        <svg className="h-5 w-5 text-stone" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
          <circle cx="12" cy="12" r="10" />
          <line x1="12" y1="8" x2="12" y2="12" />
          <line x1="12" y1="16" x2="12.01" y2="16" />
        </svg>
      </div>
      <p className="text-sm font-medium text-espresso">No {label} yet</p>
      <p className="mt-1 text-xs text-stone">Check back soon — your admin will post content here.</p>
    </div>
  );
}

// ─── Resources Tab ───────────────────────────────────────────

function ResourcesTab({
  type,
  label,
  emptyLabel,
}: {
  type: string;
  label: string;
  emptyLabel: string;
}) {
  const [resources, setResources] = useState<VaResource[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch(`/api/va-resources?type=${type}`)
      .then((r) => r.json())
      .then((d) => {
        setResources(d.resources || []);
        setLoading(false);
      })
      .catch(() => setLoading(false));
  }, [type]);

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-10 text-sm text-stone">
        <div className="h-4 w-4 rounded-full border-2 border-sand border-t-terracotta animate-spin" />
        Loading {label.toLowerCase()}...
      </div>
    );
  }

  if (resources.length === 0) {
    return <EmptyState label={emptyLabel} />;
  }

  return (
    <div className="grid gap-4 max-w-3xl">
      {resources.map((r) => (
        <ResourceCard key={r.id} resource={r} />
      ))}
    </div>
  );
}

// ─── Requests Tab ────────────────────────────────────────────

// Resolved requests accumulate forever; ten a page keeps the history scannable.
const REQUESTS_PAGE_SIZE = 10;

function RequestsTab({
  currentUserId,
  isAdmin,
}: {
  currentUserId: string;
  isAdmin: boolean;
}) {
  const { showToast } = useToast();
  const supabase = createClient();

  // ── Form state ──
  const [showForm, setShowForm] = useState(false);
  const [requesterFilter, setRequesterFilter] = useState<string>("all");
  const [pastRequestsPage, setPastRequestsPage] = useState(1);
  const [reqChoice, setReqChoice] = useState<string>("time_off");
  const choice = REQUEST_CHOICES.find((c) => c.key === reqChoice) ?? REQUEST_CHOICES[0];
  const reqType = choice.type;
  const isPartial = Boolean(choice.partial); // Short Day
  const [subject, setSubject] = useState("");
  const [message, setMessage] = useState("");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [offStartTime, setOffStartTime] = useState("13:00");
  const [offEndTime, setOffEndTime] = useState("17:00");
  // Change Shift: one or more proposed new shift windows for the admin to pick from.
  const [shiftSuggestions, setShiftSuggestions] = useState<{ start: string; end: string }[]>([{ start: "09:00", end: "17:00" }]);
  const [submitting, setSubmitting] = useState(false);
  const [submitMsg, setSubmitMsg] = useState<{ type: "ok" | "err"; text: string } | null>(null);

  // ── List state ──
  const [requests, setRequests] = useState<VaRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [adminNotes, setAdminNotes] = useState<Record<number, string>>({});
  const [processing, setProcessing] = useState<Record<string, boolean>>({});

  const fetchRequests = useCallback(async () => {
    setLoading(true);

    let query = supabase
      .from("va_requests")
      .select("*")
      .order("created_at", { ascending: false });

    // VAs only see their own; admins see all
    if (!isAdmin) {
      query = query.eq("user_id", currentUserId);
    }

    const { data } = await query;

    if (isAdmin && data) {
      // Enrich with requester names
      const { data: profiles } = await supabase
        .from("profiles")
        .select("id, full_name");
      const profileMap: Record<string, string> = {};
      (profiles || []).forEach((p: { id: string; full_name: string }) => {
        profileMap[p.id] = p.full_name;
      });
      setRequests(
        (data as VaRequest[]).map((r) => ({
          ...r,
          requester_name: profileMap[r.user_id] || "Unknown",
        }))
      );
    } else {
      setRequests((data as VaRequest[]) || []);
    }

    setLoading(false);
  }, [supabase, isAdmin, currentUserId]);

  useEffect(() => {
    fetchRequests();
  }, [fetchRequests]);

  // ── Submit new request ──
  const handleSubmit = useCallback(async () => {
    if (!subject.trim() || !message.trim()) return;
    setSubmitting(true);
    setSubmitMsg(null);

    const payload: Record<string, unknown> = {
      user_id: currentUserId,
      type: reqType,
      subject: subject.trim(),
      message: message.trim(),
    };
    if (reqType === "time_off" || reqType === "schedule_change") {
      if (startDate) payload.start_date = startDate;
      if (endDate) payload.end_date = endDate;
    }
    // Short Day = partial time off; the window marks the hours off.
    if (isPartial) {
      payload.start_time = offStartTime || null;
      payload.end_time = offEndTime || null;
    } else if (reqType === "schedule_change") {
      // Change Shift: proposed new shift windows. The first is stored in the
      // time columns; all of them are written into the message for review.
      const valid = shiftSuggestions.filter((s) => s.start && s.end);
      payload.start_time = valid[0]?.start ?? null;
      payload.end_time = valid[0]?.end ?? null;
      if (valid.length > 0) {
        const list = valid.map((s, i) => `${i + 1}. ${fmt12(s.start)}–${fmt12(s.end)}`).join("\n");
        const details = message.trim();
        payload.message = `Suggested new shift${valid.length > 1 ? "s" : ""}:\n${list}${details ? `\n\n${details}` : ""}`;
      }
    } else {
      payload.start_time = null;
      payload.end_time = null;
    }

    const { data: inserted, error } = await supabase
      .from("va_requests")
      .insert(payload)
      .select("id")
      .single();
    setSubmitting(false);

    if (error) {
      setSubmitMsg({ type: "err", text: error.message });
      return;
    }

    // Alert the admins by email (one-tap approve/decline/propose links).
    // Best-effort — never block or fail the submission on a notify hiccup.
    if (inserted?.id) {
      void fetch("/api/va-requests/notify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: inserted.id }),
      }).catch(() => {});
    }

    // Reset form
    setSubject("");
    setMessage("");
    setStartDate("");
    setEndDate("");
    setShowForm(false);
    setSubmitMsg({ type: "ok", text: "Request submitted!" });
    setTimeout(() => setSubmitMsg(null), 3000);
    fetchRequests();
  }, [supabase, currentUserId, reqType, isPartial, offStartTime, offEndTime, shiftSuggestions, subject, message, startDate, endDate, fetchRequests]);

  // ── Admin review ──
  const handleReview = useCallback(
    async (req: VaRequest, status: RequestStatus) => {
      const key = `${req.id}-${status}`;
      setProcessing((p) => ({ ...p, [key]: true }));

      const { error } = await supabase
        .from("va_requests")
        .update({
          status,
          admin_notes: adminNotes[req.id] || null,
          reviewed_by: currentUserId,
          reviewed_at: new Date().toISOString(),
        })
        .eq("id", req.id);
      if (error) showToast("error", "Couldn't save that. Please try again.");
      else showToast("success", status === "approved" ? "Request approved" : status === "denied" ? "Request declined" : "Marked as noted");

      await fetchRequests();
      setProcessing((p) => ({ ...p, [key]: false }));
    },
    [supabase, currentUserId, adminNotes, fetchRequests, showToast]
  );

  // Reviewers see everyone's requests, so they get a submitter filter; a VA only
  // ever has their own and would just be filtering a list of one name.
  const requesters = Array.from(
    new Map(requests.map((r) => [r.user_id, r.requester_name || "Unknown"])).entries()
  ).sort((a, b) => a[1].localeCompare(b[1]));

  const byRequester = requests.filter(
    (r) => requesterFilter === "all" || r.user_id === requesterFilter
  );
  const pendingRequests = byRequester.filter((r) => r.status === "pending");
  const pastRequests = byRequester.filter((r) => r.status !== "pending");

  // Only the resolved history grows without bound; pending is a working queue
  // and is meant to be seen in full.
  const pastTotalPages = Math.max(1, Math.ceil(pastRequests.length / REQUESTS_PAGE_SIZE));
  const pastPage = Math.min(pastRequestsPage, pastTotalPages);
  const pagedPastRequests = pastRequests.slice(
    (pastPage - 1) * REQUESTS_PAGE_SIZE,
    pastPage * REQUESTS_PAGE_SIZE
  );

  return (
    <div className="max-w-3xl space-y-8">

      {/* ── Submit Form (VAs + Admins can submit) ── */}
      {!showForm ? (
        <div className="flex items-center gap-4">
          <button
            onClick={() => setShowForm(true)}
            className="inline-flex items-center gap-2 rounded-lg bg-terracotta px-4 py-2.5 text-[13px] font-semibold text-white cursor-pointer transition-all hover:bg-[#a85840]"
          >
            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <line x1="12" y1="5" x2="12" y2="19" />
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
            New Request
          </button>
          {submitMsg && (
            <p className={`text-xs font-medium ${submitMsg.type === "ok" ? "text-sage" : "text-red-500"}`}>
              {submitMsg.text}
            </p>
          )}
        </div>
      ) : (
        <div className="rounded-xl border border-sand bg-white p-5 shadow-sm">
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-sm font-bold text-espresso">New Request</h3>
            <button
              onClick={() => setShowForm(false)}
              className="text-stone hover:text-espresso cursor-pointer"
            >
              <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>

          {/* Type — what the VA is requesting */}
          <div className="mb-4">
            <label className="block text-[11px] font-semibold text-walnut mb-2 tracking-wide">Request Type</label>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {REQUEST_CHOICES.map((c) => (
                <button
                  key={c.key}
                  onClick={() => setReqChoice(c.key)}
                  className={`py-2 px-3 rounded-lg text-[12px] font-medium border transition-all cursor-pointer ${
                    reqChoice === c.key
                      ? "bg-terracotta text-white border-terracotta"
                      : "bg-white text-walnut border-sand hover:border-terracotta"
                  }`}
                >
                  {c.label}
                </button>
              ))}
            </div>
          </div>

          {/* Dates — Time Off, Short Day, Change Shift */}
          {(reqType === "time_off" || reqType === "schedule_change") && (
            <div className="mb-4 space-y-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="block text-[11px] font-semibold text-walnut mb-1.5 tracking-wide">From</label>
                  <input
                    type="date"
                    value={startDate}
                    onChange={(e) => setStartDate(e.target.value)}
                    className="w-full py-2 px-3 border border-sand rounded-lg text-[13px] text-ink bg-white outline-none focus:border-terracotta"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-walnut mb-1.5 tracking-wide">To</label>
                  <input
                    type="date"
                    value={endDate}
                    onChange={(e) => setEndDate(e.target.value)}
                    className="w-full py-2 px-3 border border-sand rounded-lg text-[13px] text-ink bg-white outline-none focus:border-terracotta"
                  />
                </div>
              </div>

              {isPartial && (
                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <label className="block text-[11px] font-semibold text-walnut mb-1.5 tracking-wide">Off from</label>
                    <input
                      type="time"
                      value={offStartTime}
                      onChange={(e) => setOffStartTime(e.target.value)}
                      className="w-full py-2 px-3 border border-sand rounded-lg text-[13px] text-ink bg-white outline-none focus:border-terracotta"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-walnut mb-1.5 tracking-wide">Off until</label>
                    <input
                      type="time"
                      value={offEndTime}
                      onChange={(e) => setOffEndTime(e.target.value)}
                      className="w-full py-2 px-3 border border-sand rounded-lg text-[13px] text-ink bg-white outline-none focus:border-terracotta"
                    />
                  </div>
                  <p className="sm:col-span-2 text-[11px] text-stone">A <span className="font-semibold">Short Day</span> marks these hours off.</p>
                </div>
              )}

              {reqType === "schedule_change" && (
                <div className="space-y-2">
                  <label className="block text-[11px] font-semibold text-walnut tracking-wide">Suggested New Shift(s)</label>
                  {shiftSuggestions.map((s, i) => (
                    <div key={i} className="flex items-center gap-2">
                      <input
                        type="time"
                        value={s.start}
                        onChange={(e) => setShiftSuggestions((prev) => prev.map((x, xi) => (xi === i ? { ...x, start: e.target.value } : x)))}
                        className="flex-1 py-2 px-3 border border-sand rounded-lg text-[13px] text-ink bg-white outline-none focus:border-terracotta"
                      />
                      <span className="text-[12px] text-stone">to</span>
                      <input
                        type="time"
                        value={s.end}
                        onChange={(e) => setShiftSuggestions((prev) => prev.map((x, xi) => (xi === i ? { ...x, end: e.target.value } : x)))}
                        className="flex-1 py-2 px-3 border border-sand rounded-lg text-[13px] text-ink bg-white outline-none focus:border-terracotta"
                      />
                      {shiftSuggestions.length > 1 && (
                        <button
                          type="button"
                          onClick={() => setShiftSuggestions((prev) => prev.filter((_, xi) => xi !== i))}
                          className="px-1 text-[13px] font-semibold text-stone hover:text-terracotta"
                          aria-label="Remove suggestion"
                        >
                          ✕
                        </button>
                      )}
                    </div>
                  ))}
                  <button
                    type="button"
                    onClick={() => setShiftSuggestions((prev) => [...prev, { start: "09:00", end: "17:00" }])}
                    className="text-[12px] font-semibold text-terracotta hover:underline"
                  >
                    + Add another suggestion
                  </button>
                  <p className="text-[11px] text-stone">Propose one or more shift times — the admin can pick from your options.</p>
                </div>
              )}
            </div>
          )}

          {/* Subject */}
          <div className="mb-3">
            <label className="block text-[11px] font-semibold text-walnut mb-1.5 tracking-wide">Subject</label>
            <input
              type="text"
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              placeholder="Brief summary of your request"
              className="w-full py-2 px-3 border border-sand rounded-lg text-[13px] text-ink bg-white outline-none focus:border-terracotta placeholder:text-stone"
            />
          </div>

          {/* Message */}
          <div className="mb-4">
            <label className="block text-[11px] font-semibold text-walnut mb-1.5 tracking-wide">Details</label>
            <textarea
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              rows={4}
              placeholder="Explain your request in detail..."
              className="w-full py-2 px-3 border border-sand rounded-lg text-[13px] text-ink bg-white outline-none focus:border-terracotta placeholder:text-stone resize-none"
            />
          </div>

          <div className="flex items-center gap-3">
            <button
              onClick={handleSubmit}
              disabled={submitting || !subject.trim() || !message.trim()}
              className="rounded-lg bg-terracotta px-5 py-2.5 text-[13px] font-semibold text-white cursor-pointer transition-all hover:bg-[#a85840] disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {submitting ? "Submitting..." : "Submit Request"}
            </button>
            <button
              onClick={() => setShowForm(false)}
              className="text-xs text-stone hover:text-espresso cursor-pointer"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* ── Loading ── */}
      {loading && (
        <div className="flex items-center gap-2 py-6 text-sm text-stone">
          <div className="h-4 w-4 rounded-full border-2 border-sand border-t-terracotta animate-spin" />
          Loading requests...
        </div>
      )}

      {isAdmin && requesters.length > 1 && (
        <div className="flex items-center gap-2">
          <label className="text-[10px] font-semibold uppercase tracking-wide text-walnut">
            Requester
          </label>
          <select
            value={requesterFilter}
            onChange={(e) => {
              setRequesterFilter(e.target.value);
              setPastRequestsPage(1);
            }}
            className="rounded-lg border border-sand bg-white px-3 py-1.5 text-xs text-espresso outline-none focus:border-terracotta"
          >
            <option value="all">Everyone</option>
            {requesters.map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </div>
      )}

      {/* ── Pending requests (admin review OR VA view) ── */}
      {!loading && pendingRequests.length > 0 && (
        <section>
          <div className="flex items-center gap-2 mb-4">
            <h2 className="text-sm font-bold text-espresso">
              {isAdmin ? "Pending Requests" : "Your Pending Requests"}
            </h2>
            <span className="rounded-full bg-amber-soft px-2 py-0.5 text-[11px] font-semibold text-amber">
              {pendingRequests.length}
            </span>
          </div>

          <div className="space-y-4">
            {pendingRequests.map((req) => (
              <div key={req.id} className="rounded-xl border border-sand bg-white p-5 shadow-sm">
                <div className="flex items-start justify-between gap-3 mb-2">
                  <div>
                    {isAdmin && (
                      <p className="text-sm font-semibold text-espresso">{req.requester_name}</p>
                    )}
                    <p className={`text-sm font-semibold text-espresso ${isAdmin ? "mt-0.5" : ""}`}>
                      {req.subject}
                    </p>
                    <div className="flex items-center gap-2 mt-1">
                      <span className="inline-flex items-center rounded-full bg-parchment px-2 py-0.5 text-[11px] font-medium text-walnut">
                        {REQUEST_TYPE_LABELS[req.type]}
                      </span>
                      {req.start_date && (
                        <span className="text-[11px] text-stone">
                          {fmtDate(req.start_date)}
                          {req.end_date && req.end_date !== req.start_date
                            ? ` – ${fmtDate(req.end_date)}`
                            : ""}
                        </span>
                      )}
                    </div>
                  </div>
                  <span className={`rounded-full px-2.5 py-1 text-[11px] font-semibold shrink-0 ${STATUS_STYLES[req.status].bg} ${STATUS_STYLES[req.status].text}`}>
                    {STATUS_STYLES[req.status].label}
                  </span>
                </div>

                <p className="text-xs text-bark leading-relaxed mb-3">{req.message}</p>
                <p className="text-[11px] text-stone mb-3">{fmtDate(req.created_at)}</p>

                {/* Admin actions */}
                {isAdmin && (
                  <>
                    <div className="mb-3">
                      <label className="block text-[11px] font-semibold text-walnut mb-1 tracking-wide">
                        Notes <span className="font-normal text-stone">(optional)</span>
                      </label>
                      <input
                        type="text"
                        value={adminNotes[req.id] || ""}
                        onChange={(e) =>
                          setAdminNotes((n) => ({ ...n, [req.id]: e.target.value }))
                        }
                        placeholder="Add a note for the VA..."
                        className="w-full py-2 px-3 border border-sand rounded-lg text-[13px] text-ink bg-white outline-none focus:border-terracotta"
                      />
                    </div>
                    <div className="flex gap-2">
                      <button
                        onClick={() => handleReview(req, "approved")}
                        disabled={!!processing[`${req.id}-approved`]}
                        className="flex-1 py-2 rounded-lg bg-sage text-white text-xs font-semibold cursor-pointer transition-all hover:bg-[#4a8a6a] disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        {processing[`${req.id}-approved`] ? "..." : "Approve"}
                      </button>
                      <button
                        onClick={() => handleReview(req, "noted")}
                        disabled={!!processing[`${req.id}-noted`]}
                        className="flex-1 py-2 rounded-lg bg-parchment border border-sand text-xs font-semibold text-walnut cursor-pointer transition-all hover:border-terracotta hover:text-terracotta disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        {processing[`${req.id}-noted`] ? "..." : "Note"}
                      </button>
                      <button
                        onClick={() => handleReview(req, "denied")}
                        disabled={!!processing[`${req.id}-denied`]}
                        className="flex-1 py-2 rounded-lg bg-white border border-sand text-xs font-semibold text-bark cursor-pointer transition-all hover:border-terracotta hover:text-terracotta disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        {processing[`${req.id}-denied`] ? "..." : "Deny"}
                      </button>
                    </div>
                  </>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {/* ── Past / Resolved requests ── */}
      {!loading && pastRequests.length > 0 && (
        <section>
          <h2 className="text-sm font-bold text-espresso mb-4">Past Requests</h2>
          <div className="space-y-1.5">
            {pagedPastRequests.map((req) => (
              <div key={req.id} className="rounded-lg border border-sand bg-white">
                {/* One line per resolved request — the history is for scanning,
                    not reading. Notes stay on their own line when present. */}
                <div className="flex items-center gap-2 px-3 py-2">
                  <span className="shrink-0 inline-flex items-center rounded-full bg-parchment px-2 py-[1px] text-[9px] font-medium text-walnut">
                    {REQUEST_TYPE_LABELS[req.type]}
                  </span>
                  <span className="text-[13px] font-medium text-espresso truncate">{req.subject}</span>
                  {isAdmin && (
                    <span className="shrink-0 text-[11px] text-bark">{req.requester_name}</span>
                  )}
                  <span className="shrink-0 text-[10px] text-stone">{fmtDate(req.created_at)}</span>
                  <span className={`ml-auto shrink-0 rounded-full px-2 py-[1px] text-[9px] font-semibold ${STATUS_STYLES[req.status].bg} ${STATUS_STYLES[req.status].text}`}>
                    {STATUS_STYLES[req.status].label}
                  </span>
                </div>
                {req.admin_notes && (
                  <p className="border-t border-parchment px-3 py-1.5 text-[11px] italic text-bark">
                    &quot;{req.admin_notes}&quot;
                  </p>
                )}
              </div>
            ))}
          </div>
          {pastTotalPages > 1 && (
            <div className="mt-3 flex items-center justify-between border-t border-sand pt-2">
              <span className="text-[11px] text-bark">
                Showing {(pastPage - 1) * REQUESTS_PAGE_SIZE + 1}&ndash;
                {Math.min(pastPage * REQUESTS_PAGE_SIZE, pastRequests.length)} of{" "}
                {pastRequests.length}
              </span>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => setPastRequestsPage((n) => Math.max(1, n - 1))}
                  disabled={pastPage <= 1}
                  className="rounded-lg bg-stone/10 px-3 py-1 text-[11px] font-semibold text-stone hover:bg-stone/20 disabled:opacity-40"
                >
                  Previous
                </button>
                <span className="text-[11px] text-bark">
                  Page {pastPage} of {pastTotalPages}
                </span>
                <button
                  onClick={() => setPastRequestsPage((n) => Math.min(pastTotalPages, n + 1))}
                  disabled={pastPage >= pastTotalPages}
                  className="rounded-lg bg-stone/10 px-3 py-1 text-[11px] font-semibold text-stone hover:bg-stone/20 disabled:opacity-40"
                >
                  Next
                </button>
              </div>
            </div>
          )}
        </section>
      )}

      {/* ── Empty state ── */}
      {!loading && requests.length === 0 && (
        <div className="flex flex-col items-center justify-center py-16 text-center">
          <div className="mb-3 h-12 w-12 rounded-full bg-parchment flex items-center justify-center">
            <svg className="h-5 w-5 text-stone" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
              <path d="M9 11l3 3L22 4" />
              <path d="M21 12v7a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2h11" />
            </svg>
          </div>
          <p className="text-sm font-medium text-espresso">
            {isAdmin ? "No requests yet" : "You haven't submitted any requests yet"}
          </p>
          <p className="mt-1 text-xs text-stone">
            {isAdmin ? "Team requests will appear here." : "Click \"New Request\" above to get started."}
          </p>
        </div>
      )}
    </div>
  );
}

// ─── New Interfaces ──────────────────────────────────────────

interface VaFeedback {
  id: number;
  user_id: string;
  subject: string;
  message: string;
  category: string;
  status: "new" | "reviewed" | "actioned";
  admin_notes: string | null;
  reviewed_at: string | null;
  created_at: string;
  submitter_name?: string;
}

interface VaTraining {
  id: number;
  title: string;
  description: string | null;
  url: string | null;
  category: string;
  sort_order: number;
  created_at: string;
}

interface VaMemo {
  id: number;
  title: string;
  body: string;
  requires_confirmation: boolean;
  created_at: string;
  read_by_me: boolean;
  read_count?: number;
}

interface VaReview {
  id: number;
  user_id: string;
  title: string;
  period: string;
  overall_rating: number | null;
  strengths: string | null;
  improvements: string | null;
  comments: string | null;
  created_at: string;
  va_name?: string;
}

interface VaToken {
  id: number;
  user_id: string;
  amount: number;
  reason: string;
  awarded_at: string;
  va_name?: string;
}

interface VaDailyRating {
  id: number;
  va_id: string;
  score: number;
  notes: string | null;
  rating_date: string;
  va_name?: string;
}

const FEEDBACK_CATEGORY_LABELS: Record<string, string> = {
  general: "General",
  suggestion: "Suggestion",
  concern: "Concern",
  appreciation: "Appreciation",
};

const FEEDBACK_STATUS_STYLES: Record<string, { bg: string; text: string; label: string }> = {
  new:      { bg: "bg-amber-soft",      text: "text-amber",      label: "New"      },
  reviewed: { bg: "bg-parchment",       text: "text-walnut",     label: "Reviewed" },
  actioned: { bg: "bg-sage-soft",       text: "text-sage",       label: "Actioned" },
};

// ─── Feedback Tab ─────────────────────────────────────────────

function FeedbackTab({ currentUserId, isAdmin }: { currentUserId: string; isAdmin: boolean }) {
  const { showToast } = useToast();
  const [feedback, setFeedback] = useState<VaFeedback[]>([]);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [category, setCategory] = useState("general");
  const [feedbackType, setFeedbackType] = useState("general");
  const [regarding, setRegarding] = useState("");
  const [reason, setReason] = useState("");
  const [backgroundContext, setBackgroundContext] = useState("");
  const [subject, setSubject] = useState("");
  const [message, setMessage] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitMsg, setSubmitMsg] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  const [adminNotes, setAdminNotes] = useState<Record<number, string>>({});
  const [processing, setProcessing] = useState<Record<string, boolean>>({});

  const fetchFeedback = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/va-feedback");
      const d = await res.json();
      setFeedback(d.feedback || []);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { fetchFeedback(); }, [fetchFeedback]);

  const handleSubmit = useCallback(async () => {
    if (!subject.trim() || !message.trim()) return;
    setSubmitting(true);
    setSubmitMsg(null);
    const res = await fetch("/api/va-feedback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ subject: subject.trim(), message: message.trim(), category, feedback_type: feedbackType, regarding: regarding.trim() || undefined, reason: reason.trim() || undefined, background_context: backgroundContext.trim() || undefined }),
    });
    setSubmitting(false);
    if (res.ok) {
      setSubject(""); setMessage(""); setShowForm(false);
      setRegarding(""); setReason(""); setBackgroundContext(""); setFeedbackType("general");
      setSubmitMsg({ type: "ok", text: "Feedback submitted. Thank you!" });
      setTimeout(() => setSubmitMsg(null), 3000);
      fetchFeedback();
    } else {
      const e = await res.json();
      setSubmitMsg({ type: "err", text: e.error || "Failed to submit" });
    }
  }, [subject, message, category, fetchFeedback]);

  const handleReview = useCallback(async (id: number, status: string) => {
    const key = `${id}-${status}`;
    setProcessing((p) => ({ ...p, [key]: true }));
    const res = await fetch(`/api/va-feedback?id=${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status, admin_notes: adminNotes[id] || null }),
    });
    if (res.ok) showToast("success", status === "actioned" ? "Marked as actioned" : "Marked as reviewed");
    else showToast("error", "Couldn't save that. Please try again.");
    await fetchFeedback();
    setProcessing((p) => ({ ...p, [key]: false }));
  }, [adminNotes, fetchFeedback, showToast]);

  const newFeedback = feedback.filter((f) => f.status === "new");
  const pastFeedback = feedback.filter((f) => f.status !== "new");

  return (
    <div className="max-w-3xl space-y-8">
      {!showForm ? (
        <div className="flex items-center gap-4">
          <button
            onClick={() => setShowForm(true)}
            className="inline-flex items-center gap-2 rounded-lg bg-terracotta px-4 py-2.5 text-[13px] font-semibold text-white cursor-pointer transition-all hover:bg-[#a85840]"
          >
            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" />
            </svg>
            Share Feedback
          </button>
          {submitMsg && (
            <p className={`text-xs font-medium ${submitMsg.type === "ok" ? "text-sage" : "text-red-500"}`}>{submitMsg.text}</p>
          )}
        </div>
      ) : (
        <div className="rounded-xl border border-sand bg-white p-5 shadow-sm">
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-sm font-bold text-espresso">Share Feedback</h3>
            <button onClick={() => setShowForm(false)} className="text-stone hover:text-espresso cursor-pointer">
              <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>
          <div className="mb-4">
            <label className="block text-[11px] font-semibold text-walnut mb-2 tracking-wide">Type</label>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {([
                { value: "general", label: "General" },
                { value: "suggestion", label: "Suggestion" },
                { value: "report_issue", label: "Report an Issue" },
                { value: "appreciation", label: "Appreciation" },
                { value: "concern", label: "Concern" },
              ] as const).map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setFeedbackType(opt.value)}
                  className={`rounded-lg py-2 px-3 text-[12px] font-medium border transition-all cursor-pointer ${
                    feedbackType === opt.value
                      ? "bg-terracotta text-white border-terracotta"
                      : "bg-white text-walnut border-sand hover:border-terracotta"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
          <div className="mb-3">
            <label className="block text-[11px] font-semibold text-walnut mb-1 tracking-wide">Regarding</label>
            <input
              type="text"
              value={regarding}
              onChange={(e) => setRegarding(e.target.value)}
              placeholder="Person, thing, or item of concern..."
              className="w-full py-2 px-3 border border-sand rounded-lg text-[13px] text-ink bg-white outline-none focus:border-terracotta"
            />
          </div>
          <div className="mb-3">
            <label className="block text-[11px] font-semibold text-walnut mb-1.5 tracking-wide">Subject</label>
            <input
              type="text" value={subject} onChange={(e) => setSubject(e.target.value)}
              placeholder="Brief summary"
              className="w-full py-2 px-3 border border-sand rounded-lg text-[13px] text-ink bg-white outline-none focus:border-terracotta placeholder:text-stone"
            />
          </div>
          <div className="mb-3">
            <label className="block text-[11px] font-semibold text-walnut mb-1 tracking-wide">Reason</label>
            <input
              type="text"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Why are you submitting this?"
              className="w-full py-2 px-3 border border-sand rounded-lg text-[13px] text-ink bg-white outline-none focus:border-terracotta"
            />
          </div>
          <div className="mb-3">
            <label className="block text-[11px] font-semibold text-walnut mb-1 tracking-wide">Background / Context</label>
            <textarea
              value={backgroundContext}
              onChange={(e) => setBackgroundContext(e.target.value)}
              rows={3}
              placeholder="Any background or context..."
              className="w-full py-2 px-3 border border-sand rounded-lg text-[13px] text-ink bg-white outline-none focus:border-terracotta resize-none"
            />
          </div>
          <div className="mb-4">
            <label className="block text-[11px] font-semibold text-walnut mb-1.5 tracking-wide">Message</label>
            <textarea
              value={message} onChange={(e) => setMessage(e.target.value)} rows={4}
              placeholder="Share your thoughts..."
              className="w-full py-2 px-3 border border-sand rounded-lg text-[13px] text-ink bg-white outline-none focus:border-terracotta placeholder:text-stone resize-none"
            />
          </div>
          <div className="flex items-center gap-3">
            <button
              onClick={handleSubmit} disabled={submitting || !subject.trim() || !message.trim()}
              className="rounded-lg bg-terracotta px-5 py-2.5 text-[13px] font-semibold text-white cursor-pointer transition-all hover:bg-[#a85840] disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {submitting ? "Submitting..." : "Submit Feedback"}
            </button>
            <button onClick={() => setShowForm(false)} className="text-xs text-stone hover:text-espresso cursor-pointer">Cancel</button>
          </div>
        </div>
      )}

      {loading && (
        <div className="flex items-center gap-2 py-6 text-sm text-stone">
          <div className="h-4 w-4 rounded-full border-2 border-sand border-t-terracotta animate-spin" />Loading...
        </div>
      )}

      {!loading && isAdmin && newFeedback.length > 0 && (
        <section>
          <div className="flex items-center gap-2 mb-4">
            <h2 className="text-sm font-bold text-espresso">New Feedback</h2>
            <span className="rounded-full bg-amber-soft px-2 py-0.5 text-[11px] font-semibold text-amber">{newFeedback.length}</span>
          </div>
          <div className="space-y-4">
            {newFeedback.map((f) => (
              <div key={f.id} className="rounded-xl border border-sand bg-white p-5 shadow-sm">
                <div className="flex items-start justify-between gap-3 mb-2">
                  <div>
                    {isAdmin && <p className="text-sm font-semibold text-espresso">{f.submitter_name}</p>}
                    <p className="text-sm font-semibold text-espresso mt-0.5">{f.subject}</p>
                    <div className="flex items-center gap-2 mt-1">
                      <span className="inline-flex items-center rounded-full bg-parchment px-2 py-0.5 text-[11px] font-medium text-walnut">{FEEDBACK_CATEGORY_LABELS[f.category] || f.category}</span>
                      <span className="text-[11px] text-stone">{fmtDate(f.created_at)}</span>
                    </div>
                  </div>
                  <span className={`rounded-full px-2.5 py-1 text-[11px] font-semibold shrink-0 ${FEEDBACK_STATUS_STYLES[f.status].bg} ${FEEDBACK_STATUS_STYLES[f.status].text}`}>
                    {FEEDBACK_STATUS_STYLES[f.status].label}
                  </span>
                </div>
                <p className="text-xs text-bark leading-relaxed mb-3">{f.message}</p>
                {isAdmin && (
                  <>
                    <div className="mb-3">
                      <label className="block text-[11px] font-semibold text-walnut mb-1 tracking-wide">Notes <span className="font-normal text-stone">(optional)</span></label>
                      <input
                        type="text" value={adminNotes[f.id] || ""} onChange={(e) => setAdminNotes((n) => ({ ...n, [f.id]: e.target.value }))}
                        placeholder="Add a note..."
                        className="w-full py-2 px-3 border border-sand rounded-lg text-[13px] text-ink bg-white outline-none focus:border-terracotta"
                      />
                    </div>
                    <div className="flex gap-2">
                      <button onClick={() => handleReview(f.id, "reviewed")} disabled={!!processing[`${f.id}-reviewed`]}
                        className="flex-1 py-2 rounded-lg bg-parchment border border-sand text-xs font-semibold text-walnut cursor-pointer transition-all hover:border-terracotta hover:text-terracotta disabled:opacity-50">
                        {processing[`${f.id}-reviewed`] ? "..." : "Mark Reviewed"}
                      </button>
                      <button onClick={() => handleReview(f.id, "actioned")} disabled={!!processing[`${f.id}-actioned`]}
                        className="flex-1 py-2 rounded-lg bg-sage text-white text-xs font-semibold cursor-pointer transition-all hover:bg-[#4a8a6a] disabled:opacity-50">
                        {processing[`${f.id}-actioned`] ? "..." : "Mark Actioned"}
                      </button>
                    </div>
                  </>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {!loading && pastFeedback.length > 0 && (
        <section>
          <h2 className="text-sm font-bold text-espresso mb-4">{isAdmin ? "Past Feedback" : "Your Past Feedback"}</h2>
          <div className="space-y-3">
            {pastFeedback.map((f) => (
              <div key={f.id} className="rounded-xl border border-sand bg-white p-4 shadow-sm">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    {isAdmin && <p className="text-xs font-semibold text-espresso">{f.submitter_name}</p>}
                    <p className="text-sm font-medium text-espresso truncate">{f.subject}</p>
                    <div className="flex items-center gap-2 mt-1">
                      <span className="inline-flex items-center rounded-full bg-parchment px-2 py-0.5 text-[11px] font-medium text-walnut">{FEEDBACK_CATEGORY_LABELS[f.category] || f.category}</span>
                      <span className="text-[11px] text-stone">{fmtDate(f.created_at)}</span>
                    </div>
                    {f.admin_notes && <p className="mt-2 text-xs text-bark italic">&quot;{f.admin_notes}&quot;</p>}
                  </div>
                  <span className={`rounded-full px-2.5 py-1 text-[11px] font-semibold shrink-0 ${FEEDBACK_STATUS_STYLES[f.status].bg} ${FEEDBACK_STATUS_STYLES[f.status].text}`}>
                    {FEEDBACK_STATUS_STYLES[f.status].label}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {!loading && feedback.length === 0 && (
        <div className="flex flex-col items-center justify-center py-16 text-center">
          <div className="mb-3 h-12 w-12 rounded-full bg-parchment flex items-center justify-center">
            <svg className="h-5 w-5 text-stone" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
              <path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z" />
            </svg>
          </div>
          <p className="text-sm font-medium text-espresso">{isAdmin ? "No feedback yet" : "No feedback submitted yet"}</p>
          <p className="mt-1 text-xs text-stone">{isAdmin ? "Team feedback will appear here." : "Click \"Share Feedback\" above to get started."}</p>
        </div>
      )}
    </div>
  );
}

// ─── Reviews Tab ──────────────────────────────────────────────

function ReviewsTab({ isAdmin }: { isAdmin: boolean }) {
  const [reviews, setReviews] = useState<VaReview[]>([]);
  const [loading, setLoading] = useState(true);
  const [expanded, setExpanded] = useState<Record<number, boolean>>({});

  useEffect(() => {
    fetch("/api/va-reviews")
      .then((r) => r.json())
      .then((d) => { setReviews(d.reviews || []); setLoading(false); })
      .catch(() => setLoading(false));
  }, []);

  const STARS = [1, 2, 3, 4, 5];

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-10 text-sm text-stone">
        <div className="h-4 w-4 rounded-full border-2 border-sand border-t-terracotta animate-spin" />
        Loading reviews...
      </div>
    );
  }

  if (reviews.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-16 text-center">
        <div className="mb-3 h-12 w-12 rounded-full bg-parchment flex items-center justify-center">
          <svg className="h-5 w-5 text-stone" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
            <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
          </svg>
        </div>
        <p className="text-sm font-medium text-espresso">No reviews yet</p>
        <p className="mt-1 text-xs text-stone">Performance reviews will appear here once they&apos;re published.</p>
      </div>
    );
  }

  return (
    <div className="max-w-3xl space-y-4">
      {reviews.map((r) => (
        <div key={r.id} className="rounded-xl border border-sand bg-white p-5 shadow-sm">
          <div className="flex items-start justify-between gap-3 mb-3">
            <div>
              {isAdmin && <p className="text-sm font-semibold text-espresso">{r.va_name}</p>}
              <h3 className={`text-sm font-semibold text-espresso ${isAdmin ? "mt-0.5" : ""}`}>{r.title}</h3>
              <div className="flex items-center gap-2 mt-1">
                <span className="inline-flex items-center rounded-full bg-parchment px-2 py-0.5 text-[11px] font-medium text-walnut">{r.period}</span>
                <span className="text-[11px] text-stone">{fmtDate(r.created_at)}</span>
              </div>
            </div>
            {r.overall_rating && (
              <div className="flex items-center gap-0.5 shrink-0">
                {STARS.map((s) => (
                  <svg key={s} className={`h-4 w-4 ${s <= r.overall_rating! ? "text-amber fill-current" : "text-sand"}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                    <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
                  </svg>
                ))}
              </div>
            )}
          </div>

          {expanded[r.id] && (
            <div className="space-y-3 mt-3 pt-3 border-t border-parchment">
              {r.strengths && (
                <div>
                  <p className="text-[11px] font-semibold text-walnut mb-1 tracking-wide">Strengths</p>
                  <p className="text-xs text-bark leading-relaxed">{r.strengths}</p>
                </div>
              )}
              {r.improvements && (
                <div>
                  <p className="text-[11px] font-semibold text-walnut mb-1 tracking-wide">Areas to Improve</p>
                  <p className="text-xs text-bark leading-relaxed">{r.improvements}</p>
                </div>
              )}
              {r.comments && (
                <div>
                  <p className="text-[11px] font-semibold text-walnut mb-1 tracking-wide">Additional Comments</p>
                  <p className="text-xs text-bark leading-relaxed">{r.comments}</p>
                </div>
              )}
            </div>
          )}

          {(r.strengths || r.improvements || r.comments) && (
            <button
              onClick={() => setExpanded((e) => ({ ...e, [r.id]: !e[r.id] }))}
              className="mt-3 text-[11px] text-terracotta hover:underline cursor-pointer"
            >
              {expanded[r.id] ? "Show less" : "Read full review"}
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

// ─── Tokens Tab ───────────────────────────────────────────────

function TokensTab({ currentUserId, isAdmin }: { currentUserId: string; isAdmin: boolean }) {
  const [tokens, setTokens] = useState<VaToken[]>([]);
  const [ratings, setRatings] = useState<VaDailyRating[]>([]);
  const [loading, setLoading] = useState(true);
  const [view, setView] = useUrlTab<"overview" | "tokens" | "ratings">("view", "overview", ["overview", "tokens", "ratings"]);

  useEffect(() => {
    Promise.all([
      fetch("/api/va-tokens").then((r) => r.json()),
      fetch("/api/va-ratings").then((r) => r.json()),
    ]).then(([tokData, ratData]) => {
      setTokens(tokData.tokens || []);
      setRatings(ratData.ratings || []);
      setLoading(false);
    }).catch(() => setLoading(false));
  }, []);

  const totalTokens = tokens.reduce((sum, t) => sum + t.amount, 0);
  const avgRating = ratings.length > 0
    ? (ratings.reduce((sum, r) => sum + r.score, 0) / ratings.length).toFixed(1)
    : null;

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-10 text-sm text-stone">
        <div className="h-4 w-4 rounded-full border-2 border-sand border-t-terracotta animate-spin" />
        Loading tokens & ratings...
      </div>
    );
  }

  // ── Back button shared across sub-views ──
  const BackButton = () => (
    <button
      onClick={() => setView("overview")}
      className="flex items-center gap-1.5 text-[12px] font-semibold text-walnut hover:text-espresso transition-colors mb-4"
    >
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <path d="M19 12H5M12 5l-7 7 7 7" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      Back to Overview
    </button>
  );

  // ── Tokens-only sub-view ──
  if (view === "tokens") {
    return (
      <div className="max-w-3xl">
        <BackButton />
        <div className="space-y-5">
          {/* Total Tokens summary card */}
          <div className="rounded-xl border border-sand bg-white p-5 shadow-sm text-center w-full max-w-xs">
            <p className="text-3xl font-bold text-terracotta">{totalTokens}</p>
            <p className="text-[11px] font-semibold text-walnut mt-1 tracking-wide">TOTAL TOKENS</p>
          </div>

          {/* Itemized token awards */}
          {tokens.length > 0 ? (
            <section>
              <h2 className="text-sm font-bold text-espresso mb-3">Token Awards</h2>
              <div className="space-y-2">
                {tokens.map((t) => (
                  <div key={t.id} className="rounded-xl border border-sand bg-white p-4 shadow-sm flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      {isAdmin && <p className="text-xs font-semibold text-espresso">{t.va_name}</p>}
                      <p className="text-sm font-medium text-espresso truncate">{t.reason}</p>
                      <p className="text-[11px] text-stone mt-0.5">{fmtDate(t.awarded_at)}</p>
                    </div>
                    <span className="shrink-0 rounded-full bg-terracotta px-3 py-1 text-sm font-bold text-white">+{t.amount}</span>
                  </div>
                ))}
              </div>
            </section>
          ) : (
            <div className="flex flex-col items-center justify-center py-12 text-center">
              <div className="mb-3 h-12 w-12 rounded-full bg-parchment flex items-center justify-center">
                <svg className="h-5 w-5 text-stone" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                  <circle cx="12" cy="8" r="6" /><path d="M8.21 13.89L7 23l5-3 5 3-1.21-9.12" />
                </svg>
              </div>
              <p className="text-sm font-medium text-espresso">No tokens yet</p>
              <p className="mt-1 text-xs text-stone">Token awards will appear here when granted.</p>
            </div>
          )}
        </div>
      </div>
    );
  }

  // ── Ratings-only sub-view ──
  if (view === "ratings") {
    return (
      <div className="max-w-3xl">
        <BackButton />
        <div className="space-y-5">
          {/* Avg Rating summary card */}
          <div className="rounded-xl border border-sand bg-white p-5 shadow-sm text-center w-full max-w-xs">
            {avgRating ? (
              <>
                <p className="text-3xl font-bold text-terracotta">{avgRating}</p>
                <div className="flex justify-center gap-0.5 mt-1">
                  {[1,2,3,4,5].map((s) => (
                    <svg key={s} className={`h-3.5 w-3.5 ${s <= Math.round(parseFloat(avgRating)) ? "text-amber fill-current" : "text-sand"}`} viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.5">
                      <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
                    </svg>
                  ))}
                </div>
                <p className="text-[11px] font-semibold text-walnut mt-1 tracking-wide">AVG RATING</p>
              </>
            ) : (
              <>
                <p className="text-2xl font-bold text-stone">—</p>
                <p className="text-[11px] font-semibold text-walnut mt-1 tracking-wide">AVG RATING</p>
              </>
            )}
          </div>

          {/* Daily ratings list */}
          {ratings.length > 0 ? (
            <section>
              <h2 className="text-sm font-bold text-espresso mb-3">Performance Ratings</h2>
              <div className="space-y-2">
                {ratings.map((r) => (
                  <div key={r.id} className="rounded-xl border border-sand bg-white p-4 shadow-sm flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      {isAdmin && <p className="text-xs font-semibold text-espresso">{r.va_name}</p>}
                      <p className="text-sm font-medium text-espresso">{new Date(r.rating_date).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })}</p>
                      {r.notes && <p className="text-xs text-stone mt-0.5 truncate">{r.notes}</p>}
                    </div>
                    <div className="flex items-center gap-0.5 shrink-0">
                      {[1,2,3,4,5].map((s) => (
                        <svg key={s} className={`h-4 w-4 ${s <= r.score ? "text-amber fill-current" : "text-sand"}`} viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.5">
                          <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
                        </svg>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          ) : (
            <div className="flex flex-col items-center justify-center py-12 text-center">
              <div className="mb-3 h-12 w-12 rounded-full bg-parchment flex items-center justify-center">
                <svg className="h-5 w-5 text-stone" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                  <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
                </svg>
              </div>
              <p className="text-sm font-medium text-espresso">No ratings yet</p>
              <p className="mt-1 text-xs text-stone">Performance ratings will appear here.</p>
            </div>
          )}
        </div>
      </div>
    );
  }

  // ── Overview (default) — combined view with clickable summary cards ──
  return (
    <div className="max-w-3xl space-y-6">
      {/* Clickable summary cards side by side */}
      <div className="grid grid-cols-2 gap-4">
        {/* Total Tokens card → navigates to tokens sub-view */}
        <button
          onClick={() => setView("tokens")}
          className="rounded-xl border border-sand bg-white p-5 shadow-sm text-center hover:border-terracotta/40 hover:shadow-md transition-all group"
        >
          <p className="text-3xl font-bold text-terracotta">{totalTokens}</p>
          <p className="text-[11px] font-semibold text-walnut mt-1 tracking-wide">TOTAL TOKENS</p>
          <p className="text-[10px] text-stone mt-2 group-hover:text-bark transition-colors">Tap to view awards →</p>
        </button>

        {/* Avg Rating card → navigates to ratings sub-view */}
        <button
          onClick={() => setView("ratings")}
          className="rounded-xl border border-sand bg-white p-5 shadow-sm text-center hover:border-terracotta/40 hover:shadow-md transition-all group"
        >
          {avgRating ? (
            <>
              <p className="text-3xl font-bold text-terracotta">{avgRating}</p>
              <div className="flex justify-center gap-0.5 mt-1">
                {[1,2,3,4,5].map((s) => (
                  <svg key={s} className={`h-3.5 w-3.5 ${s <= Math.round(parseFloat(avgRating)) ? "text-amber fill-current" : "text-sand"}`} viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.5">
                    <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
                  </svg>
                ))}
              </div>
            </>
          ) : (
            <p className="text-2xl font-bold text-stone">—</p>
          )}
          <p className="text-[11px] font-semibold text-walnut mt-1 tracking-wide">AVG RATING</p>
          <p className="text-[10px] text-stone mt-2 group-hover:text-bark transition-colors">Tap to view ratings →</p>
        </button>
      </div>

    </div>
  );
}

// ─── Paystubs Tab ────────────────────────────────────────────

interface PaystubRecord {
  id: string;
  pay_period_label: string;
  sent_at: string;
  amount_paid: number;
  gross_pay: number;
  payment_method: string | null;
  paystub_link: string | null;
  period_start: string | null;
  period_end: string | null;
  total_hours_ms: number | null;
  pay_rate: number | null;
  pay_rate_type: string | null;
  confirmation_number: string | null;
  payment_date: string | null;
  personal_message: string | null;
  by_date: Record<string, ByDateValue> | null;
  currency: string | null;
}

interface PerTaskEarning {
  id: number;
  rate: number | null;
  status: string;
  assigned_at: string;
  project_task_assignments: {
    id: number;
    custom_task_name: string | null;
    task_library: { id: number; task_name: string } | null;
    project_tags: { id: number; account: string; project_name: string } | null;
  } | null;
}

const PER_TASK_STATUS_MAP: Record<string, { label: string; cls: string }> = {
  approved: { label: "Approved", cls: "bg-emerald-100 text-emerald-700" },
  completed: { label: "Completed", cls: "bg-green-100 text-green-800" },
  paid: { label: "Paid", cls: "bg-purple-100 text-purple-700" },
};

// Long enough that most people never page, short enough that the tab does
// not become a scroll.
const PAYSTUBS_PER_PAGE = 10;

function PaystubsTab({ currentUserId }: { currentUserId: string }) {
  const supabase = createClient();
  const [page, setPage] = useState(0);
  const [paystubs, setPaystubs] = useState<PaystubRecord[]>([]);
  const [perTaskEarnings, setPerTaskEarnings] = useState<PerTaskEarning[]>([]);
  const [loading, setLoading] = useState(true);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [payCurrency, setPayCurrency] = useState<string | null>(null);

  useEffect(() => {
    async function load() {
      try {
        const [paystubRes, perTaskRes, profileRes] = await Promise.all([
          supabase
            .from("paystub_snapshots")
            .select("id, pay_period_label, sent_at, amount_paid, gross_pay, payment_method, paystub_link, period_start, period_end, total_hours_ms, pay_rate, pay_rate_type, confirmation_number, payment_date, personal_message, by_date, currency")
            .eq("user_id", currentUserId)
            .order("sent_at", { ascending: false }),
          supabase
            .from("va_task_assignments")
            .select(
              "id, rate, status, assigned_at, project_task_assignments(id, custom_task_name, task_library(id, task_name), project_tags(id, account, project_name))"
            )
            .eq("va_id", currentUserId)
            .eq("billing_type", "fixed")
            .in("status", ["approved", "completed", "paid"])
            .order("assigned_at", { ascending: false }),
          supabase.from("profiles").select("pay_currency").eq("id", currentUserId).single(),
        ]);
        setPaystubs((paystubRes.data as PaystubRecord[]) || []);
        setPerTaskEarnings(((perTaskRes.data ?? []) as unknown) as PerTaskEarning[]);
        setPayCurrency((profileRes.data?.pay_currency as string | null) ?? null);
      } catch {
        // non-fatal
      } finally {
        setLoading(false);
      }
    }
    load();
  }, [supabase, currentUserId]);

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-10 text-sm text-stone">
        <div className="h-4 w-4 rounded-full border-2 border-sand border-t-terracotta animate-spin" />
        Loading...
      </div>
    );
  }

  const pendingPayout = perTaskEarnings
    .filter((e) => e.status === "approved" || e.status === "completed")
    .reduce((sum, e) => sum + (e.rate ?? 0), 0);

  return (
    <div className="max-w-2xl space-y-8">

      {/* ── Per-Task Earnings ── */}
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <h3 className="text-sm font-bold text-espresso">Per-Task Earnings</h3>
          {pendingPayout > 0 && (
            <span className="text-xs font-semibold text-sage bg-sage-soft px-3 py-1 rounded-full">
              {formatPayMoney(pendingPayout, payCurrency)} pending payout
            </span>
          )}
        </div>
        {perTaskEarnings.length === 0 ? (
          <p className="text-sm text-stone italic py-2">No approved per-task earnings yet.</p>
        ) : (
          <div className="rounded-xl border border-sand bg-white overflow-hidden shadow-sm">
            <table className="w-full">
              <thead>
                <tr className="bg-parchment border-b border-sand">
                  <th className="text-[11px] font-semibold text-walnut uppercase tracking-wider px-4 py-3 text-left">Task</th>
                  <th className="text-[11px] font-semibold text-walnut uppercase tracking-wider px-4 py-3 text-left">Account</th>
                  <th className="text-[11px] font-semibold text-walnut uppercase tracking-wider px-4 py-3 text-right">Rate</th>
                  <th className="text-[11px] font-semibold text-walnut uppercase tracking-wider px-4 py-3 text-left">Status</th>
                </tr>
              </thead>
              <tbody>
                {perTaskEarnings.map((e) => {
                  const taskName =
                    e.project_task_assignments?.custom_task_name ??
                    e.project_task_assignments?.task_library?.task_name ??
                    "Task";
                  const account = e.project_task_assignments?.project_tags?.account ?? "";
                  const project = e.project_task_assignments?.project_tags?.project_name ?? "";
                  const { label, cls } = PER_TASK_STATUS_MAP[e.status] ?? {
                    label: e.status,
                    cls: "bg-stone/10 text-stone",
                  };
                  return (
                    <tr key={e.id} className="border-b border-sand last:border-0">
                      <td className="px-4 py-3 text-sm font-medium text-espresso">{taskName}</td>
                      <td className="px-4 py-3 text-sm text-stone">
                        {account || "—"}
                        {project ? <span className="text-stone/60"> / {project}</span> : ""}
                      </td>
                      <td className="px-4 py-3 text-sm font-semibold text-sage text-right">
                        {e.rate != null
                          ? formatPayMoney(e.rate, payCurrency)
                          : "—"}
                      </td>
                      <td className="px-4 py-3">
                        <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold ${cls}`}>
                          {label}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* ── Paystubs ── */}
      {(() => {
        const fmtCurrency = (v: number | null | undefined, currency: string | null) =>
          v != null
            ? formatPayMoney(v, currency)
            : "—";
        const fmtDate = (d: string | null) =>
          d
            ? new Date(d).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
            : null;

        const pageCount = Math.max(1, Math.ceil(paystubs.length / PAYSTUBS_PER_PAGE));
        // A deleted paystub can strand the view past the last page.
        const safePage = Math.min(page, pageCount - 1);
        const from = safePage * PAYSTUBS_PER_PAGE;
        const visible = paystubs.slice(from, from + PAYSTUBS_PER_PAGE);

        return (
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-espresso">Paystubs</h3>
              {paystubs.length > PAYSTUBS_PER_PAGE && (
                <span className="text-[11px] text-stone">
                  {from + 1}–{Math.min(from + PAYSTUBS_PER_PAGE, paystubs.length)} of {paystubs.length}
                </span>
              )}
            </div>

            {paystubs.length === 0 ? (
              <p className="text-sm text-stone italic py-2">No paystubs yet.</p>
            ) : (
              <div className="rounded-xl border border-sand bg-white overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="border-b border-sand bg-cream/60">
                        <th className="text-left text-[10px] font-semibold text-walnut uppercase tracking-wide px-4 py-2">Pay Period</th>
                        <th className="text-left text-[10px] font-semibold text-walnut uppercase tracking-wide px-3 py-2">Sent</th>
                        <th className="text-left text-[10px] font-semibold text-walnut uppercase tracking-wide px-3 py-2">Method</th>
                        <th className="text-right text-[10px] font-semibold text-walnut uppercase tracking-wide px-4 py-2">PDF</th>
                      </tr>
                    </thead>
                    <tbody>
                      {visible.map((p) => {
                        const periodLabel =
                          p.period_start && p.period_end
                            ? `${fmtDate(p.period_start)} – ${fmtDate(p.period_end)}`
                            : null;
                        const hoursLabel =
                          p.total_hours_ms != null ? `${(p.total_hours_ms / 3600000).toFixed(2)}h` : "—";
                        const isExpanded = expandedId === p.id;
                        const byDateEntries = p.by_date
                          ? Object.entries(p.by_date)
                              .map(([date, v]) => [date, normalizeByDateValue(v, p.pay_rate)] as const)
                              .sort(([a], [b]) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
                          : [];
                        // Distinct per-day rates (chronological) — more than one
                        // means the period spans a rate change.
                        const distinctRates = [
                          ...new Set(byDateEntries.map(([, { rate }]) => rate).filter((r): r is number => r != null)),
                        ];
                        const isFixedPeriod = isFixedPeriodRate(p.pay_rate_type);

                        return (
                          <Fragment key={p.id}>
                            <tr
                              onClick={() => setExpandedId(isExpanded ? null : p.id)}
                              className={`cursor-pointer border-b border-sand/60 transition-colors ${isExpanded ? "bg-cream" : "hover:bg-cream/60"}`}
                            >
                              <td className="px-4 py-2.5">
                                <div className="flex items-center gap-2">
                                  <svg
                                    className={`h-3 w-3 shrink-0 text-bark transition-transform ${isExpanded ? "rotate-180" : ""}`}
                                    viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
                                  >
                                    <polyline points="6 9 12 15 18 9" />
                                  </svg>
                                  <span className="font-semibold text-espresso">{p.pay_period_label}</span>
                                </div>
                              </td>
                              <td className="px-3 py-2.5 text-stone whitespace-nowrap">
                                {new Date(p.sent_at).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}
                              </td>
                              <td className="px-3 py-2.5">
                                {p.payment_method ? (
                                  <span className="text-[10px] capitalize rounded-full bg-parchment px-2 py-0.5 text-walnut font-medium whitespace-nowrap">
                                    {p.payment_method.replace(/_/g, " ")}
                                  </span>
                                ) : (
                                  <span className="text-stone">—</span>
                                )}
                              </td>
                              <td className="px-4 py-2.5 text-right whitespace-nowrap">
                                {/* Its own click target — opening the PDF should not
                                    also toggle the row underneath it. */}
                                <a
                                  href={`/api/paystub/print?id=${p.id}`}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  onClick={(e) => e.stopPropagation()}
                                  className="text-[11px] font-semibold text-sage hover:text-espresso hover:underline"
                                >
                                  Download
                                </a>
                              </td>
                            </tr>

                            {isExpanded && (
                              <tr className="border-b border-sand/60 bg-cream/40">
                                <td colSpan={4} className="px-4 py-3">
                                  <div className="grid grid-cols-2 gap-x-4 gap-y-2">
                                    {periodLabel && (
                                      <div className="col-span-2">
                                        <p className="text-[10px] font-semibold text-walnut uppercase tracking-wide">Period</p>
                                        <p className="text-[13px] text-espresso">{periodLabel}</p>
                                      </div>
                                    )}
                                    <div>
                                      <p className="text-[10px] font-semibold text-walnut uppercase tracking-wide">Hours</p>
                                      <p className="text-[13px] text-espresso">{hoursLabel}</p>
                                    </div>
                                    <div>
                                      <p className="text-[10px] font-semibold text-walnut uppercase tracking-wide">Pay Rate</p>
                                      <p className="text-[13px] text-espresso">
                                        {isFixedPeriod
                                          ? p.pay_rate != null
                                            ? `${fmtCurrency(p.pay_rate, p.currency)}/mo (salary)`
                                            : "—"
                                          : distinctRates.length > 1
                                            ? distinctRates.map((r) => `${fmtCurrency(r, p.currency)}/hr`).join(" → ")
                                            : p.pay_rate != null
                                              ? `${fmtCurrency(p.pay_rate, p.currency)}/hr`
                                              : "—"}
                                      </p>
                                    </div>
                                    <div>
                                      <p className="text-[10px] font-semibold text-walnut uppercase tracking-wide">Gross Pay</p>
                                      <p className="text-[13px] text-espresso">{fmtCurrency(p.gross_pay, p.currency)}</p>
                                    </div>
                                    <div>
                                      <p className="text-[10px] font-semibold text-walnut uppercase tracking-wide">Amount Paid</p>
                                      <p className="text-[13px] font-semibold text-espresso">{fmtCurrency(p.amount_paid, p.currency)}</p>
                                    </div>
                                    <div>
                                      <p className="text-[10px] font-semibold text-walnut uppercase tracking-wide">Confirmation #</p>
                                      <p className="text-[13px] text-espresso">{p.confirmation_number || "—"}</p>
                                    </div>
                                    {p.payment_date && (
                                      <div>
                                        <p className="text-[10px] font-semibold text-walnut uppercase tracking-wide">Payment Date</p>
                                        <p className="text-[13px] text-espresso">
                                          {new Date(p.payment_date + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" })}
                                        </p>
                                      </div>
                                    )}
                                    {p.personal_message && (
                                      <div className="col-span-2">
                                        <p className="text-[10px] font-semibold text-walnut uppercase tracking-wide">Note</p>
                                        <p className="text-[13px] text-espresso">{p.personal_message}</p>
                                      </div>
                                    )}
                                  </div>

                                  <div className="mt-3 border-t border-sand pt-3">
                                    <p className="text-[10px] font-semibold text-walnut uppercase tracking-wide mb-2">Daily Breakdown</p>
                                    {byDateEntries.length === 0 ? (
                                      <p className="text-xs text-stone italic">No daily data available.</p>
                                    ) : (
                                      <table className="w-full text-xs">
                                        <thead>
                                          <tr className="border-b border-sand">
                                            <th className="text-left text-[10px] font-semibold text-walnut uppercase tracking-wide py-1.5 pr-4">Date</th>
                                            <th className="text-right text-[10px] font-semibold text-walnut uppercase tracking-wide py-1.5 pr-4">Hours</th>
                                            <th className="text-right text-[10px] font-semibold text-walnut uppercase tracking-wide py-1.5">Amount</th>
                                          </tr>
                                        </thead>
                                        <tbody>
                                          {byDateEntries.map(([date, { ms, rate }]) => {
                                            const hrs = ms / 3_600_000;
                                            const amt = isFixedPeriod ? null : rate != null ? hrs * rate : null;
                                            return (
                                              <tr key={date} className="border-b border-sand/50 last:border-0">
                                                <td className="py-1.5 pr-4 text-espresso">
                                                  {new Date(date + "T12:00:00Z").toLocaleDateString("en-US", {
                                                    weekday: "short", month: "short", day: "numeric", timeZone: "UTC",
                                                  })}
                                                </td>
                                                <td className="py-1.5 pr-4 text-right text-stone">{hrs.toFixed(2)}h</td>
                                                <td className="py-1.5 text-right text-espresso font-medium">
                                                  {amt != null
                                                    ? formatPayMoney(amt, p.currency)
                                                    : "—"}
                                                </td>
                                              </tr>
                                            );
                                          })}
                                        </tbody>
                                      </table>
                                    )}
                                  </div>
                                </td>
                              </tr>
                            )}
                          </Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {pageCount > 1 && (
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => { setExpandedId(null); setPage(Math.max(0, safePage - 1)); }}
                  disabled={safePage === 0}
                  className="px-3 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors disabled:opacity-40"
                >
                  Previous
                </button>
                <span className="text-[11px] text-stone">Page {safePage + 1} of {pageCount}</span>
                <button
                  type="button"
                  onClick={() => { setExpandedId(null); setPage(Math.min(pageCount - 1, safePage + 1)); }}
                  disabled={safePage >= pageCount - 1}
                  className="px-3 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors disabled:opacity-40"
                >
                  Next
                </button>
              </div>
            )}
          </div>
        );
      })()}
    </div>
  );
}

// ─── Change Password Tab ──────────────────────────────────────

function PortalChangePasswordTab() {
  const supabase = createClient();
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [pwSaving, setPwSaving] = useState(false);
  const [pwMsg, setPwMsg] = useState<{ type: "ok" | "err"; text: string } | null>(null);

  const handlePasswordChange = useCallback(async () => {
    if (!newPassword || newPassword.length < 6) {
      setPwMsg({ type: "err", text: "Password must be at least 6 characters." });
      return;
    }
    if (newPassword !== confirmPassword) {
      setPwMsg({ type: "err", text: "Passwords don't match." });
      return;
    }

    setPwSaving(true);
    setPwMsg(null);
    const { error } = await supabase.auth.updateUser({ password: newPassword });
    setPwSaving(false);

    if (error) {
      setPwMsg({ type: "err", text: error.message });
      return;
    }

    setNewPassword("");
    setConfirmPassword("");
    setPwMsg({ type: "ok", text: "Password updated!" });
    setTimeout(() => setPwMsg(null), 3000);
  }, [supabase, newPassword, confirmPassword]);

  return (
    <div className="max-w-sm rounded-xl border border-sand bg-white p-6 shadow-sm">
      {pwMsg?.type === "ok" && (
        <div className="mb-4 rounded-lg border border-sage bg-sage-soft px-4 py-2.5 text-xs font-medium text-sage">
          {pwMsg.text}
        </div>
      )}
      {pwMsg?.type === "err" && (
        <div className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-2.5 text-xs text-red-600">
          {pwMsg.text}
        </div>
      )}

      <div className="mb-4">
        <label className="mb-1.5 block text-[11px] font-semibold tracking-wide text-walnut">
          New Password
        </label>
        <input
          type="password"
          value={newPassword}
          onChange={(e) => setNewPassword(e.target.value)}
          placeholder="Min. 6 characters"
          className="w-full rounded-lg border border-sand px-3.5 py-2.5 text-[13px] text-espresso outline-none transition-all focus:border-terracotta focus:shadow-[0_0_0_3px_rgba(194,105,79,0.08)]"
        />
      </div>

      <div className="mb-4">
        <label className="mb-1.5 block text-[11px] font-semibold tracking-wide text-walnut">
          Confirm Password
        </label>
        <input
          type="password"
          value={confirmPassword}
          onChange={(e) => setConfirmPassword(e.target.value)}
          placeholder="Repeat new password"
          className="w-full rounded-lg border border-sand px-3.5 py-2.5 text-[13px] text-espresso outline-none transition-all focus:border-terracotta focus:shadow-[0_0_0_3px_rgba(194,105,79,0.08)]"
        />
      </div>

      <button
        onClick={handlePasswordChange}
        disabled={pwSaving || !newPassword || !confirmPassword}
        className="rounded-lg bg-terracotta px-6 py-2.5 text-[13px] font-semibold text-white transition-all hover:bg-[#a85840] disabled:cursor-not-allowed disabled:opacity-50"
      >
        {pwSaving ? "Updating..." : "Update Password"}
      </button>
    </div>
  );
}

// ─── Main Portal Page ────────────────────────────────────────

export default function VaPortalPage() {
  // Times on bug-report notes are shown in org time, like everywhere else.
  const orgTimezone = useOrgTimezone();
  const supabase = createClient();
  const [activeTab, setActiveTab] = useUrlTab<PortalTab>("tab", "profile");
  // Phones: the side menu is a drawer (PhoneSideMenu); picking a tab closes it.
  const [menuOpen, setMenuOpen] = useState(false);
  const pickTab = (t: PortalTab) => {
    setActiveTab(t);
    setMenuOpen(false);
  };
  const [profile, setProfile] = useState<Profile | null>(null);
  const [currentUserId, setCurrentUserId] = useState<string>("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    async function load() {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return;
      setCurrentUserId(user.id);
      const { data } = await supabase
        .from("profiles")
        .select("*")
        .eq("id", user.id)
        .single();
      if (data) setProfile(data as Profile);
      setLoading(false);
    }
    load();
  }, [supabase]);

  const isAdmin = hasModerationAccess(profile);
  // Working on bug reports is narrower than portal moderation — only IT and the
  // Founder/CEO triage them, because they are the ones who act on them.
  const canReviewReports = canReviewBugReports(profile);

  const tabLabel: Record<PortalTab, string> = {
    profile: "My Profile",
    onboarding: "Start Here",
    sops: "SOPs",
    jobs: "Job Postings",
    requests: "Requests",
    paystubs: "Paystubs",
    feedback: "Feedback",
    trainings: "Trainings",
    memos: "Memos",
    coaching_notes: "Communication & Coaching",
    reviews: "Performance Reviews",
    tokens: "Tokens & Ratings",
    change_password: "Change Password",
    bug_reports: "Bugs & Feature Requests",
  };

  const tabSubtitle: Record<PortalTab, string> = {
    profile: "Edit your personal info and payment details",
    onboarding: "Everything you need to get started",
    sops: "Standard operating procedures for your role",
    jobs: "Open positions and opportunities",
    requests: isAdmin ? "Review and respond to team requests" : "Submit and track your requests",
    paystubs: "Your payment history and paystub records",
    feedback: isAdmin ? "Review feedback from your team" : "Share feedback with the team",
    trainings: "Training materials and resources",
    memos: "Team updates and announcements",
    coaching_notes: "Private communication and coaching from your supervisor",
    reviews: isAdmin ? "Manage performance reviews" : "Your performance reviews",
    tokens: isAdmin ? "Award tokens and rate performance" : "Your tokens and performance ratings",
    change_password: "Update your account password",
    bug_reports: isAdmin
      ? "Review bug reports and feature requests from the team"
      : "Report a bug or request a feature for MinuteFlow",
  };

  if (loading) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center">
        <div className="h-6 w-6 rounded-full border-2 border-sand border-t-terracotta animate-spin" />
      </div>
    );
  }

  return (
    <div className="flex min-h-[calc(100vh-56px)]">
      {/* ─── Left Sidebar ───────────────────────────────────── */}
      <PhoneDrawerBackdrop open={menuOpen} onClose={() => setMenuOpen(false)} />
      <aside className={`w-56 shrink-0 flex-col border-r border-sand bg-parchment ${phoneDrawerClass(menuOpen)}`}>
        <div className="sticky top-14 pt-4 pb-6">
          {/* Portal header */}
          <div className="px-4 pb-3 border-b border-sand mb-3">
            <p className="text-[11px] font-bold text-stone tracking-widest uppercase">Portal</p>
            {profile && (
              <p className="text-xs font-medium text-espresso mt-0.5 truncate">{profile.full_name}</p>
            )}
          </div>

          <nav className="space-y-0.5 px-2">
            {PORTAL_TABS.map((tab) => {
              const isActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  onClick={() => pickTab(tab.id)}
                  className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-left text-[13px] font-medium transition-colors cursor-pointer ${
                    isActive
                      ? "bg-terracotta text-white"
                      : "text-walnut hover:bg-sand hover:text-espresso"
                  }`}
                >
                  <span className="shrink-0">{tab.icon}</span>
                  {tab.label}
                </button>
              );
            })}
          </nav>

          {/* ─── Bugs & Feature Requests — bottom CTA ────────── */}
          <div className="px-2 mt-4 pt-4 border-t border-sand">
            <button
              onClick={() => pickTab("bug_reports")}
              className={`w-full flex items-center gap-2.5 px-3 py-2.5 rounded-lg text-[13px] font-semibold transition-colors cursor-pointer ${
                activeTab === "bug_reports"
                  ? "bg-terracotta text-white"
                  : "bg-terracotta-soft text-terracotta hover:bg-terracotta hover:text-white"
              }`}
            >
              <BugIcon className="h-4 w-4 shrink-0" />
              Bugs & Requests
            </button>
          </div>
        </div>
      </aside>

      {/* ─── Main Content ───────────────────────────────────── */}
      <main className="flex-1 min-w-0 p-4 md:p-8">
        <PhoneMenuButton label={tabLabel[activeTab]} onClick={() => setMenuOpen(true)} />
        {/* Page header */}
        <div className="mb-6">
          <h1 className="text-xl font-bold text-espresso">{tabLabel[activeTab]}</h1>
          <p className="text-sm text-stone mt-0.5">{tabSubtitle[activeTab]}</p>
        </div>

        {/* Tab content */}
        {activeTab === "profile" && profile && (
          <VAProfileTab profile={profile} onSaved={setProfile} />
        )}
        {activeTab === "onboarding" && (
          <MyClientPosts kind="broadcasts" categories={["onboarding"]}>
            <VaBroadcastsPortalTab category="onboarding" />
          </MyClientPosts>
        )}
        {activeTab === "sops" && (
          <MyClientPosts kind="resources">
            <ResourcesTab type="sop" label="SOPs" emptyLabel="SOPs" />
          </MyClientPosts>
        )}
        {activeTab === "jobs" && (
          <MyClientPosts kind="broadcasts" categories={["job_posting"]}>
            <VaBroadcastsPortalTab category="job_posting" />
          </MyClientPosts>
        )}
        {activeTab === "requests" && currentUserId && (
          <>
            <MyClientRequests kind="requests" />
            <RequestsTab currentUserId={currentUserId} isAdmin={isAdmin} />
          </>
        )}
        {activeTab === "paystubs" && currentUserId && (
          <PaystubsTab currentUserId={currentUserId} />
        )}
        {activeTab === "feedback" && currentUserId && (
          <>
            <MyClientRequests kind="feedback" />
            <FeedbackTab currentUserId={currentUserId} isAdmin={isAdmin} />
          </>
        )}
        {activeTab === "trainings" && (
          <MyClientPosts kind="broadcasts" categories={["training"]}>
            <VaBroadcastsPortalTab category="training" />
          </MyClientPosts>
        )}
        {activeTab === "memos" && (
          <MyClientPosts kind="broadcasts" categories={["memo", "announcement"]}>
            <VaBroadcastsPortalTab category={["memo", "announcement"]} />
          </MyClientPosts>
        )}
        {activeTab === "coaching_notes" && (
          <MyClientPosts kind="broadcasts" categories={["coaching_notes"]}>
            <VaBroadcastsPortalTab category="coaching_notes" />
          </MyClientPosts>
        )}
        {activeTab === "reviews" && (
          <ReviewsTab isAdmin={isAdmin} />
        )}
        {activeTab === "tokens" && currentUserId && (
          <TokensTab currentUserId={currentUserId} isAdmin={isAdmin} />
        )}
        {activeTab === "change_password" && (
          <PortalChangePasswordTab />
        )}
        {activeTab === "bug_reports" && currentUserId && (
          <BugReportTab currentUserId={currentUserId} isAdmin={canReviewReports} orgTimezone={orgTimezone} />
        )}
      </main>
    </div>
  );
}

// ─── Bug Report Interfaces ───────────────────────────────────

interface BugReport {
  id: number;
  user_id: string;
  username: string;
  full_name: string;
  report_type: ReportType;
  urgency: ReportUrgency | null;
  title: string;
  description: string;
  report_date: string;
  status: "submitted" | "testing" | "fixed" | "dismissed";
  dismiss_reason: string | null;
  handled_by_name: string | null;
  archived_at: string | null;
  tags: string[] | null;
  drive_file_ids: string[];
  admin_notes: string | null;
  reviewed_at: string | null;
  created_at: string;
}

// Enough reports per page to scan at a glance without endless scrolling.
const REPORTS_PAGE_SIZE = 10;

const BUG_STATUS_STYLES: Record<string, { bg: string; text: string; border: string }> = {
  submitted: { bg: "bg-amber-soft",      text: "text-amber",      border: "border-amber-200"    },
  testing:   { bg: "bg-slate-blue-soft", text: "text-slate-blue", border: "border-slate-blue/20" },
  fixed:     { bg: "bg-sage-soft",       text: "text-sage",       border: "border-sage/20"       },
  dismissed: { bg: "bg-stone/10",         text: "text-stone",      border: "border-stone/20"      },
};

const REPORT_TYPE_STYLES: Record<ReportType, { bg: string; text: string; border: string }> = {
  bug:     { bg: "bg-terracotta-soft", text: "text-terracotta", border: "border-terracotta/20" },
  feature: { bg: "bg-plum-soft",       text: "text-plum",       border: "border-plum/20"       },
};

// ─── Bug Report Tab ──────────────────────────────────────────

function BugReportTab({
  currentUserId,
  isAdmin,
  orgTimezone,
}: {
  currentUserId: string;
  isAdmin: boolean;
  orgTimezone: string;
}) {
  const { showToast } = useToast();
  const [reports, setReports] = useState<BugReport[]>([]);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [typeFilter, setTypeFilter] = useState<"all" | ReportType>("all");
  // Opens on Submitted — the reports nobody has picked up yet are the ones
  // worth landing on.
  const [statusFilter, setStatusFilter] = useState<"all" | BugReport["status"] | "archived">("submitted");
  const [tagFilter, setTagFilter] = useState<string>("all");
  const [page, setPage] = useState(1);
  // Which report is being viewed full-size, and from which thumbnail.
  const [lightbox, setLightbox] = useState<{ urls: string[]; index: number } | null>(null);
  const [dismissingId, setDismissingId] = useState<number | null>(null);
  const [dismissReason, setDismissReason] = useState("");
  const [reporterFilter, setReporterFilter] = useState<string>("all");
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [statusUpdating, setStatusUpdating] = useState<Record<number, boolean>>({});
  const [statusError, setStatusError] = useState<string | null>(null);

  const fetchReports = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/bug-reports");
      const d = await res.json();
      setReports(d.reports || []);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { fetchReports(); }, [fetchReports]);

  // A report can be corrected by the person who filed it, but only while it is
  // still Submitted. Once a reviewer moves it to Testing the wording is what
  // they are testing against, so it freezes and further detail goes in a note.
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editDescription, setEditDescription] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);

  const saveEdit = useCallback(async (id: number) => {
    setSavingEdit(true);
    setStatusError(null);
    try {
      const res = await fetch(`/api/bug-reports?id=${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: editTitle, description: editDescription }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not save changes");
      setReports((rs) =>
        rs.map((r) =>
          r.id === id ? { ...r, title: editTitle.trim(), description: editDescription.trim() } : r
        )
      );
      setEditingId(null);
      showToast("success", "Report updated");
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : "Could not save changes");
    } finally {
      setSavingEdit(false);
    }
  }, [editTitle, editDescription, showToast]);

  const handleArchive = useCallback(async (id: number, archived: boolean) => {
    setStatusUpdating((s) => ({ ...s, [id]: true }));
    setStatusError(null);
    const res = await fetch(`/api/bug-reports?id=${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ archived }),
    });
    setStatusUpdating((s) => ({ ...s, [id]: false }));
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      setStatusError(e.error || "Could not archive");
      return;
    }
    setReports((rs) =>
      rs.map((r) =>
        r.id === id ? { ...r, archived_at: archived ? new Date().toISOString() : null } : r
      )
    );
    showToast("success", archived ? "Report archived" : "Report restored");
  }, [showToast]);

  const handleStatusChange = useCallback(async (id: number, status: string, reason?: string) => {
    setStatusUpdating((s) => ({ ...s, [id]: true }));
    setStatusError(null);
    const res = await fetch(`/api/bug-reports?id=${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(reason ? { status, dismiss_reason: reason } : { status }),
    });
    setStatusUpdating((s) => ({ ...s, [id]: false }));
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      setStatusError(e.error || "Could not update status");
    } else {
      showToast("success", "Status updated");
    }
    fetchReports();
  }, [fetchReports, showToast]);

  // Type first, so the status counts describe the list you're actually looking
  // at rather than the whole table.
  const reportReporters = Array.from(
    new Map(reports.map((r) => [r.user_id, r.full_name || "Unknown"])).entries()
  ).sort((a, b) => a[1].localeCompare(b[1]));
  const archivedReportCount = reports.filter((r) => r.archived_at).length;

  const reportTags = Array.from(new Set(reports.flatMap((r) => r.tags ?? []))).sort((a, b) =>
    a.localeCompare(b)
  );

  const typeScopedReports = reports.filter(
    // Archived reports are filed away by a reviewer; the portal has no archive
    // view to send anyone to, so they drop out of the requester's list.
    (r) =>
      (reporterFilter === "all" || r.user_id === reporterFilter) &&
      (typeFilter === "all" || (r.report_type || "bug") === typeFilter) &&
      (tagFilter === "all" || (r.tags ?? []).includes(tagFilter))
  );
  const visibleReports =
    statusFilter === "archived"
      ? typeScopedReports.filter((r) => r.archived_at)
      : typeScopedReports.filter(
          (r) => !r.archived_at && (statusFilter === "all" || r.status === statusFilter)
        );

  // Clamped, not reset through an effect: filtering to a shorter list while on
  // a later page would otherwise leave an empty screen.
  const totalPages = Math.max(1, Math.ceil(visibleReports.length / REPORTS_PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageReports = visibleReports.slice(
    (safePage - 1) * REPORTS_PAGE_SIZE,
    safePage * REPORTS_PAGE_SIZE
  );

  return (
    <div className="space-y-6 max-w-2xl">
      {/* One toolbar: the action on the left, every filter grouped on the right.
          These were two rows with a justify-between between them, which spaced
          the controls out across the width and read as clutter. */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          onClick={() => setShowForm(true)}
          className="px-4 py-2 rounded-lg bg-sage text-white text-[13px] font-semibold hover:bg-sage/90 transition-colors"
        >
          + New Report
        </button>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          <select
            value={typeFilter}
            onChange={(e) => { setTypeFilter(e.target.value as "all" | ReportType); setPage(1); }}
            className="rounded-lg border border-sand bg-white px-2.5 py-1.5 text-[11px] text-espresso outline-none focus:border-terracotta"
          >
            <option value="all">All types</option>
            <option value="bug">Bugs</option>
            <option value="feature">Features</option>
          </select>

          {isAdmin && reportReporters.length > 1 && (
            <select
              value={reporterFilter}
              onChange={(e) => { setReporterFilter(e.target.value); setPage(1); }}
              className="rounded-lg border border-sand bg-white px-2.5 py-1.5 text-[11px] text-espresso outline-none focus:border-terracotta"
            >
              <option value="all">Everyone</option>
              {reportReporters.map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          )}

          {reportTags.length > 0 && (
            <select
              value={tagFilter}
              onChange={(e) => { setTagFilter(e.target.value); setPage(1); }}
              className="rounded-lg border border-sand bg-white px-2.5 py-1.5 text-[11px] text-espresso outline-none focus:border-terracotta"
            >
              <option value="all">All topics</option>
              {reportTags.map((tag) => (
                <option key={tag} value={tag} className="capitalize">
                  {tag}
                </option>
              ))}
            </select>
          )}

          {/* No "Status" label — the selected option already says Submitted (12).
              Archived rides in here rather than as its own toggle. */}
          <select
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value as "all" | BugReport["status"] | "archived");
              setPage(1);
            }}
            className="rounded-lg border border-sand bg-white px-2.5 py-1.5 text-[11px] text-espresso outline-none focus:border-terracotta"
          >
            {([
              { value: "submitted" as const, label: "Submitted" },
              { value: "testing" as const, label: "Testing" },
              { value: "fixed" as const, label: "Fixed" },
              { value: "dismissed" as const, label: "Dismissed" },
              { value: "all" as const, label: "All" },
            ]).map(({ value, label }) => {
              const count =
                value === "all"
                  ? typeScopedReports.filter((r) => !r.archived_at).length
                  : typeScopedReports.filter((r) => !r.archived_at && r.status === value).length;
              return (
                <option key={value} value={value}>
                  {label} ({count})
                </option>
              );
            })}
            {isAdmin && <option value="archived">Archived ({archivedReportCount})</option>}
          </select>
        </div>
      </div>

      {/* The same form the nav button opens — one code path for both entries */}
      <ReportIssueModal
        open={showForm}
        onClose={() => setShowForm(false)}
        onSubmitted={fetchReports}
      />

      {statusError && (
        <p className="text-xs font-medium text-terracotta">{statusError}</p>
      )}

      {/* Loading */}
      {loading && (
        <div className="flex items-center gap-2 py-6 text-sm text-stone">
          <div className="h-4 w-4 rounded-full border-2 border-sand border-t-terracotta animate-spin" />
          Loading reports...
        </div>
      )}

      {/* Reports list */}
      {!loading && visibleReports.length > 0 && (
        <div className="space-y-3">
          {pageReports.map((report) => {
            const style = BUG_STATUS_STYLES[report.status] || BUG_STATUS_STYLES.submitted;
            const reportType: ReportType = report.report_type || "bug";
            const typeStyle = REPORT_TYPE_STYLES[reportType];
            const statusLabels = REPORT_STATUS_LABEL[reportType];
            const isExpanded = expandedId === report.id;
            return (
              <div key={report.id} className="rounded-lg border border-sand bg-white overflow-hidden">
                {/* One row per report: name, title, date and badges on a single
                    line. Stacked three-line cards turned a dozen reports into a
                    page of scrolling. */}
                <div
                  className="flex items-center gap-2 px-3 py-2 cursor-pointer hover:bg-cream transition-colors"
                  onClick={() => setExpandedId(isExpanded ? null : report.id)}
                >
                  <span className={`shrink-0 text-[9px] font-semibold px-1.5 py-[1px] rounded-full ${typeStyle.bg} ${typeStyle.text} border ${typeStyle.border}`}>
                    {reportType === "bug" ? "Bug" : "Feature"}
                  </span>
                  <span className={`shrink-0 text-[9px] font-semibold px-1.5 py-[1px] rounded-full border ${REPORT_URGENCY_STYLES[report.urgency || "important"]}`}>
                    {REPORT_URGENCY_LABEL[report.urgency || "important"]}
                  </span>
                  <span className="text-[13px] font-medium text-espresso truncate">{report.title}</span>
                  {(report.tags ?? []).map((tag) => (
                    <span
                      key={tag}
                      className="shrink-0 rounded-full bg-slate-blue-soft px-1.5 py-[1px] text-[9px] font-semibold capitalize text-slate-blue"
                    >
                      {tag}
                    </span>
                  ))}
                  {isAdmin && (
                    <span className="shrink-0 text-[11px] text-bark">{report.full_name}</span>
                  )}
                  <span className="shrink-0 text-[10px] text-stone">{fmtDate(report.report_date)}</span>
                  <span className={`ml-auto shrink-0 text-[9px] font-semibold px-2 py-[1px] rounded-full ${style.bg} ${style.text} border ${style.border}`}>
                    {statusLabels[report.status] || report.status}
                  </span>
                  {report.handled_by_name && (
                    <span className="shrink-0 text-[10px] text-bark" title="Working on this">
                      {report.handled_by_name}
                    </span>
                  )}
                  <svg className={`h-3.5 w-3.5 shrink-0 text-stone transition-transform ${isExpanded ? "rotate-180" : ""}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M6 9l6 6 6-6" />
                  </svg>
                </div>

                {isExpanded && (
                  <div className="px-4 pb-4 border-t border-sand space-y-3 pt-3">
                    {editingId === report.id ? (
                      <div className="space-y-2">
                        <input
                          type="text"
                          value={editTitle}
                          onChange={(e) => setEditTitle(e.target.value)}
                          className="w-full rounded-lg border border-sand bg-white px-2 py-1.5 text-[13px] font-semibold text-espresso outline-none focus:border-terracotta"
                        />
                        <textarea
                          value={editDescription}
                          onChange={(e) => setEditDescription(e.target.value)}
                          rows={4}
                          className="w-full rounded-lg border border-sand bg-white px-2 py-1.5 text-xs text-espresso outline-none focus:border-terracotta"
                        />
                        <div className="flex items-center gap-2">
                          <button
                            onClick={() => saveEdit(report.id)}
                            disabled={savingEdit || !editTitle.trim() || !editDescription.trim()}
                            className="rounded-lg bg-sage px-3 py-1 text-[11px] font-semibold text-white hover:bg-sage/90 disabled:opacity-50"
                          >
                            {savingEdit ? "Saving..." : "Save changes"}
                          </button>
                          <button
                            onClick={() => setEditingId(null)}
                            className="rounded-lg bg-stone/10 px-3 py-1 text-[11px] font-semibold text-stone hover:bg-stone/20"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="space-y-1.5">
                        <p className="text-xs text-bark leading-relaxed">{report.description}</p>
                        {report.user_id === currentUserId && report.status === "submitted" && (
                          <button
                            onClick={() => {
                              setEditingId(report.id);
                              setEditTitle(report.title);
                              setEditDescription(report.description);
                            }}
                            className="text-[11px] font-semibold text-slate-blue hover:text-espresso"
                          >
                            Edit request
                          </button>
                        )}
                        {report.user_id === currentUserId && report.status !== "submitted" && (
                          <p className="text-[10px] italic text-stone">
                            Locked — this is being worked on. Add a note below instead.
                          </p>
                        )}
                      </div>
                    )}

                    {report.drive_file_ids && report.drive_file_ids.length > 0 && (
                      <div>
                        <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase mb-1.5">Screenshots</p>
                        <div className="flex flex-wrap gap-2">
                          {report.drive_file_ids.map((fileId, i) => (
                            <button
                              key={fileId}
                              type="button"
                              onClick={() =>
                                setLightbox({
                                  urls: report.drive_file_ids.map(
                                    (id) => `/api/drive-image?id=${id}`
                                  ),
                                  index: i,
                                })
                              }
                              className="overflow-hidden rounded border border-sand transition-all hover:border-terracotta"
                            >
                              {/* eslint-disable-next-line @next/next/no-img-element */}
                              <img
                                src={`/api/drive-image?id=${fileId}`}
                                alt="Screenshot"
                                loading="lazy"
                                className="h-[64px] w-[86px] object-cover"
                              />
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    {report.admin_notes && (
                      <p className="text-xs text-bark italic">"{report.admin_notes}"</p>
                    )}

                    <BugReportTagEditor
                      reportId={report.id}
                      tags={report.tags ?? []}
                      knownTags={reportTags}
                      canEdit={isAdmin || (report.user_id === currentUserId && report.status === "submitted")}
                      onSaved={(next) =>
                        setReports((rs) =>
                          rs.map((r) => (r.id === report.id ? { ...r, tags: next } : r))
                        )
                      }
                    />

                    <BugReportNotes
                      reportId={report.id}
                      currentUserId={currentUserId}
                      timezone={orgTimezone}
                      canDelete={report.status === "submitted"}
                    />

                    {/* Only admins can move status — the PATCH route rejects
                        everyone else, so showing the control to a VA would only
                        hand them an error. */}
                    {isAdmin && (
                      <div className="flex items-center gap-2 pt-1">
                        <label className="text-[11px] font-semibold text-walnut">Status:</label>
                        <select
                          value={report.status}
                          disabled={!!statusUpdating[report.id]}
                          onChange={(e) => {
                            if (e.target.value === "dismissed") {
                              setDismissReason("");
                              setDismissingId(report.id);
                              return;
                            }
                            handleStatusChange(report.id, e.target.value);
                          }}
                          className="rounded-lg border border-sand px-2 py-1 text-[11px] text-espresso outline-none bg-white"
                        >
                          <option value="submitted">{statusLabels.submitted}</option>
                          <option value="testing">{statusLabels.testing}</option>
                          <option value="fixed">{statusLabels.fixed}</option>
                          <option value="dismissed">{statusLabels.dismissed}</option>
                        </select>
                        <button
                          onClick={() => handleArchive(report.id, !report.archived_at)}
                          disabled={!!statusUpdating[report.id]}
                          className="rounded-lg bg-stone/10 px-2.5 py-1 text-[11px] font-semibold text-stone transition-colors hover:bg-stone/20 disabled:opacity-50"
                        >
                          {report.archived_at ? "Restore" : "Archive"}
                        </button>
                        {statusUpdating[report.id] && (
                          <div className="h-3.5 w-3.5 rounded-full border-2 border-sand border-t-terracotta animate-spin" />
                        )}
                      </div>
                    )}

                    {dismissingId === report.id && (
                      <div className="rounded-lg border border-sand bg-cream p-2">
                        <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wide text-walnut">
                          Why is this being dismissed?
                        </label>
                        <textarea
                          autoFocus
                          value={dismissReason}
                          onChange={(e) => setDismissReason(e.target.value)}
                          rows={2}
                          placeholder="The requester sees this — say what was decided and why."
                          className="w-full rounded-lg border border-sand bg-white px-2 py-1.5 text-xs text-espresso outline-none focus:border-terracotta"
                        />
                        <div className="mt-1.5 flex items-center gap-2">
                          <button
                            disabled={!dismissReason.trim() || !!statusUpdating[report.id]}
                            onClick={async () => {
                              await handleStatusChange(report.id, "dismissed", dismissReason.trim());
                              setDismissingId(null);
                              setDismissReason("");
                            }}
                            className="rounded-lg bg-sage px-3 py-1 text-[11px] font-semibold text-white hover:bg-sage/90 disabled:opacity-50"
                          >
                            Dismiss report
                          </button>
                          <button
                            onClick={() => { setDismissingId(null); setDismissReason(""); }}
                            className="rounded-lg bg-stone/10 px-3 py-1 text-[11px] font-semibold text-stone hover:bg-stone/20"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}

                    {report.status === "dismissed" && report.dismiss_reason && (
                      <p className="rounded-lg border border-stone/20 bg-stone/5 px-2 py-1.5 text-[11px] text-bark">
                        <span className="font-semibold text-espresso">Dismissed:</span>{" "}
                        {report.dismiss_reason}
                      </p>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {!loading && totalPages > 1 && (
        <div className="flex items-center justify-between border-t border-sand pt-3">
          <span className="text-[11px] text-bark">
            Showing {(safePage - 1) * REPORTS_PAGE_SIZE + 1}&ndash;
            {Math.min(safePage * REPORTS_PAGE_SIZE, visibleReports.length)} of{" "}
            {visibleReports.length}
          </span>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setPage((n) => Math.max(1, n - 1))}
              disabled={safePage <= 1}
              className="rounded-lg bg-stone/10 px-3 py-1 text-[11px] font-semibold text-stone transition-colors hover:bg-stone/20 disabled:opacity-40"
            >
              Previous
            </button>
            <span className="text-[11px] text-bark">
              Page {safePage} of {totalPages}
            </span>
            <button
              onClick={() => setPage((n) => Math.min(totalPages, n + 1))}
              disabled={safePage >= totalPages}
              className="rounded-lg bg-stone/10 px-3 py-1 text-[11px] font-semibold text-stone transition-colors hover:bg-stone/20 disabled:opacity-40"
            >
              Next
            </button>
          </div>
        </div>
      )}

      {/* Empty state */}
      {!loading && visibleReports.length === 0 && (
        <div className="flex flex-col items-center justify-center py-16 text-center">
          <div className="mb-3 h-12 w-12 rounded-full bg-parchment flex items-center justify-center">
            <svg className="h-5 w-5 text-stone" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
              <path d="M12 22c4.418 0 8-3.582 8-8s-3.582-8-8-8-8 3.582-8 8 3.582 8 8 8z" />
              <path d="M12 8v4" />
              <path d="M12 16h.01" />
            </svg>
          </div>
          {/* An empty list because of a filter is a different message from an
              empty list because nothing has ever been reported. */}
          <p className="text-sm font-medium text-espresso">
            {reports.length > 0
              ? statusFilter === "archived"
                ? "Nothing archived yet"
                : "Nothing matches these filters"
              : isAdmin ? "Nothing here yet" : "Nothing submitted yet"}
          </p>
          <p className="mt-1 text-xs text-stone">
            {reports.length > 0
              ? "Try a different status — everything is under All."
              : isAdmin
              ? "Bug reports and feature requests from the team will appear here."
              : "Use \"New Report\" above — or the Report Bug / Idea button in the top bar."}
          </p>
        </div>
      )}

      {lightbox && (
        <ScreenshotLightbox
          urls={lightbox.urls}
          initialIndex={lightbox.index}
          onClose={() => setLightbox(null)}
        />
      )}
    </div>
  );
}
