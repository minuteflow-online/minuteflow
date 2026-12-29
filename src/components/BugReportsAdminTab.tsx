"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import BugReportNotes, { type BugReportNotesHandle } from "@/components/BugReportNotes";
import BugReportTagEditor from "@/components/BugReportTagEditor";
import ScreenshotLightbox from "@/components/ScreenshotLightbox";
import { useToast } from "@/contexts/ToastProvider";
import {
  REPORT_URGENCY_LABEL,
  REPORT_URGENCY_ORDER,
  REPORT_URGENCY_STYLES,
  type ReportUrgency,
} from "@/components/ReportIssueModal";

/**
 * Bugs and feature requests in the admin panel.
 *
 * These were only ever visible in the portal, behind a button below the sidebar's
 * tab list — so reports arrived and nobody reviewing from admin could find them.
 * Reads the same /api/bug-reports endpoint the portal uses; that route returns
 * every report to a reviewer and only their own to everyone else.
 */

type ReportType = "bug" | "feature";
type ReportStatus = "submitted" | "testing" | "fixed" | "dismissed";

interface BugReport {
  /** Set when a client (employer) login filed it — the company's name. */
  client_company?: string;
  id: number;
  user_id: string;
  username: string;
  full_name: string;
  report_type: ReportType | null;
  urgency: ReportUrgency | null;
  title: string;
  description: string;
  report_date: string;
  status: ReportStatus;
  drive_file_ids: string[] | null;
  admin_notes: string | null;
  reviewed_at: string | null;
  tags: string[] | null;
  dismiss_reason: string | null;
  handled_by_name: string | null;
  archived_at: string | null;
  created_at: string;
}

const STATUS_STYLES: Record<ReportStatus, string> = {
  submitted: "bg-amber-soft text-amber border-amber-200",
  testing: "bg-slate-blue-soft text-slate-blue border-slate-blue/20",
  fixed: "bg-sage-soft text-sage border-sage/20",
  dismissed: "bg-stone/10 text-stone border-stone/20",
};

const TYPE_STYLES: Record<ReportType, string> = {
  bug: "bg-terracotta-soft text-terracotta border-terracotta/20",
  feature: "bg-plum-soft text-plum border-plum/20",
};

const STATUS_ORDER: ReportStatus[] = ["submitted", "testing", "fixed", "dismissed"];

// Archived is not a status on the record — a fixed report and a dismissed one
// can both be archived — but it is the same question when you are choosing what
// to look at, so it rides in the same dropdown.
type StatusChoice = "all" | ReportStatus | "archived";

// Enough to scan a screen of reports without the list running off the page.
const PAGE_SIZE = 15;

export default function BugReportsAdminTab({
  orgTimezone,
  currentUserId,
}: {
  orgTimezone: string;
  currentUserId?: string;
}) {
  const { showToast } = useToast();
  const [reports, setReports] = useState<BugReport[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [typeFilter, setTypeFilter] = useState<"all" | ReportType>("all");
  const [urgencyFilter, setUrgencyFilter] = useState<"all" | ReportUrgency>("all");
  const [statusFilter, setStatusFilter] = useState<StatusChoice>("submitted");
  const [reporterFilter, setReporterFilter] = useState<string>("all");
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [updating, setUpdating] = useState<Record<number, boolean>>({});
  const [tagFilter, setTagFilter] = useState<string>("all");
  const [page, setPage] = useState(1);
  const [lightbox, setLightbox] = useState<{ urls: string[]; index: number } | null>(null);
  // Which report is mid-dismissal, and the reason being typed for it.
  const [dismissingId, setDismissingId] = useState<number | null>(null);
  const [dismissReason, setDismissReason] = useState("");
  // Set when a status button is clicked while that report's note composer has
  // an unsaved draft — the status doesn't apply until "Save & Mark as ___" is
  // clicked, so attaching a screenshot as proof of a fix is a deliberate,
  // visible step rather than something that happens straight away.
  const [pendingStatus, setPendingStatus] = useState<{ id: number; status: ReportStatus } | null>(null);
  // A status/archive change made from an open report's own panel must not pull
  // that report out of the filtered list it's sitting in — the current filter
  // is almost always "match my current status", so acting on a report is
  // exactly what makes it stop matching. Losing the row unmounts its note
  // composer along with any unsaved draft or attached screenshot. This keeps
  // the report visible until you deliberately move on (change filters, or
  // open a different report).
  const [keepVisibleId, setKeepVisibleId] = useState<number | null>(null);
  // One note composer per report, so a status button can flush whatever's
  // sitting unsaved in it before the status actually changes — see
  // BugReportNotesHandle for why that matters.
  const noteRefs = useRef<Record<number, BugReportNotesHandle | null>>({});

  const fetchReports = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/bug-reports");
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not load reports");
      setReports(data.reports || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load reports");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchReports();
  }, [fetchReports]);

  const updateStatus = useCallback(async (id: number, status: ReportStatus, reason?: string) => {
    setUpdating((u) => ({ ...u, [id]: true }));
    setError(null);
    try {
      const res = await fetch(`/api/bug-reports?id=${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(reason ? { status, dismiss_reason: reason } : { status }),
      });
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        throw new Error(e.error || "Could not update status");
      }
      // Updated in place rather than refetched: a refetch re-applies the status
      // filter, and the row just moved would vanish from under the cursor.
      setReports((rs) =>
        rs.map((r) =>
          r.id === id
            ? { ...r, status, dismiss_reason: status === "dismissed" ? reason ?? null : null }
            : r
        )
      );
      showToast("success", "Status updated");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update status");
    } finally {
      setUpdating((u) => ({ ...u, [id]: false }));
    }
  }, [showToast]);

  // Saves whatever's sitting in that report's note composer, if anything, so
  // a screenshot attached "as proof" right before hitting Fixed doesn't get
  // silently left behind. Returns false only when there was a draft AND it
  // failed to save — callers should stop and not change status in that case.
  const flushNoteDraft = useCallback(async (id: number) => {
    const handle = noteRefs.current[id];
    if (!handle?.hasDraft()) return true;
    setUpdating((u) => ({ ...u, [id]: true }));
    const ok = await handle.flush();
    if (!ok) setUpdating((u) => ({ ...u, [id]: false }));
    return ok;
  }, []);

  const updateUrgency = useCallback(async (id: number, urgency: ReportUrgency) => {
    setUpdating((u) => ({ ...u, [id]: true }));
    setError(null);
    try {
      const res = await fetch(`/api/bug-reports?id=${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ urgency }),
      });
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        throw new Error(e.error || "Could not update urgency");
      }
      setReports((rs) => rs.map((r) => (r.id === id ? { ...r, urgency } : r)));
      showToast("success", "Urgency updated");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update urgency");
    } finally {
      setUpdating((u) => ({ ...u, [id]: false }));
    }
  }, [showToast]);

  const setArchived = useCallback(async (id: number, archived: boolean) => {
    setUpdating((u) => ({ ...u, [id]: true }));
    setError(null);
    try {
      const res = await fetch(`/api/bug-reports?id=${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ archived }),
      });
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        throw new Error(e.error || "Could not archive");
      }
      setReports((rs) =>
        rs.map((r) =>
          r.id === id ? { ...r, archived_at: archived ? new Date().toISOString() : null } : r
        )
      );
      showToast("success", archived ? "Report archived" : "Report restored");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not archive");
    } finally {
      setUpdating((u) => ({ ...u, [id]: false }));
    }
  }, [showToast]);

  // Built from tags actually in use, not a fixed vocabulary — a topic nobody
  // has tagged is a filter nobody needs.
  const allTags = useMemo(
    () => Array.from(new Set(reports.flatMap((r) => r.tags ?? []))).sort((a, b) => a.localeCompare(b)),
    [reports]
  );

  const reporters = useMemo(() => {
    const names = new Map<string, string>();
    reports.forEach((r) => names.set(r.user_id, r.full_name || r.username || "Unknown"));
    return Array.from(names.entries()).sort((a, b) => a[1].localeCompare(b[1]));
  }, [reports]);

  // Type and reporter narrow the set first, so the status counts describe the
  // list actually on screen rather than the whole table.
  const scoped = reports.filter(
    (r) =>
      (typeFilter === "all" || (r.report_type || "bug") === typeFilter) &&
      (urgencyFilter === "all" || (r.urgency || "important") === urgencyFilter) &&
      (reporterFilter === "all" || r.user_id === reporterFilter) &&
      (tagFilter === "all" || (r.tags ?? []).includes(tagFilter))
  );
  // The archive is a separate shelf: everything else is the working list, so a
  // status view never mixes archived reports back in. Within that, most
  // urgent first — this is the list a reviewer opens to decide what to work
  // on next, so it should already read in that order rather than making them
  // filter to find the fires.
  const baseVisible = (
    statusFilter === "archived"
      ? scoped.filter((r) => r.archived_at)
      : scoped.filter(
          (r) => !r.archived_at && (statusFilter === "all" || r.status === statusFilter)
        )
  )
    .slice()
    .sort((a, b) => {
      const rank = REPORT_URGENCY_ORDER.indexOf(a.urgency || "important") - REPORT_URGENCY_ORDER.indexOf(b.urgency || "important");
      return rank !== 0 ? rank : b.created_at.localeCompare(a.created_at);
    });
  // Pin the report just acted on back into view if the status/archive change
  // pushed it out of the current filter — see keepVisibleId above.
  const keptReport = keepVisibleId != null ? scoped.find((r) => r.id === keepVisibleId) : undefined;
  const visible =
    keptReport && !baseVisible.some((r) => r.id === keptReport.id)
      ? [keptReport, ...baseVisible]
      : baseVisible;

  // Clamped rather than reset through an effect: archiving the last report on
  // the final page shortens the list, and a stale page number would otherwise
  // leave an empty screen.
  const totalPages = Math.max(1, Math.ceil(visible.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageItems = visible.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  const countFor = (choice: StatusChoice) =>
    choice === "archived"
      ? scoped.filter((r) => r.archived_at).length
      : choice === "all"
        ? scoped.filter((r) => !r.archived_at).length
        : scoped.filter((r) => !r.archived_at && r.status === choice).length;

  const formatWhen = (iso: string) =>
    new Date(iso).toLocaleString("en-US", {
      timeZone: orgTimezone,
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    });

  return (
    <div className="rounded-xl border border-sand bg-white">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-parchment px-5 py-4">
        <h2 className="text-sm font-bold text-espresso">Bugs &amp; Feature Requests</h2>
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={typeFilter}
            onChange={(e) => { setTypeFilter(e.target.value as "all" | ReportType); setPage(1); setKeepVisibleId(null); setPendingStatus(null); }}
            className="rounded-lg border border-sand bg-white px-3 py-1.5 text-xs text-espresso outline-none transition-colors focus:border-terracotta"
          >
            <option value="all">All types</option>
            <option value="bug">Bugs</option>
            <option value="feature">Features</option>
          </select>
          <select
            value={urgencyFilter}
            onChange={(e) => { setUrgencyFilter(e.target.value as "all" | ReportUrgency); setPage(1); setKeepVisibleId(null); setPendingStatus(null); }}
            className="rounded-lg border border-sand bg-white px-3 py-1.5 text-xs text-espresso outline-none transition-colors focus:border-terracotta"
          >
            <option value="all">Any urgency</option>
            {REPORT_URGENCY_ORDER.map((u) => (
              <option key={u} value={u}>
                {REPORT_URGENCY_LABEL[u]}
              </option>
            ))}
          </select>
          <select
            value={reporterFilter}
            onChange={(e) => { setReporterFilter(e.target.value); setPage(1); setKeepVisibleId(null); setPendingStatus(null); }}
            className="rounded-lg border border-sand bg-white px-3 py-1.5 text-xs text-espresso outline-none transition-colors focus:border-terracotta"
          >
            <option value="all">Everyone</option>
            {reporters.map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
          {allTags.length > 0 && (
            <select
              value={tagFilter}
              onChange={(e) => { setTagFilter(e.target.value); setPage(1); setKeepVisibleId(null); setPendingStatus(null); }}
              className="rounded-lg border border-sand bg-white px-3 py-1.5 text-xs text-espresso outline-none transition-colors focus:border-terracotta"
            >
              <option value="all">All topics</option>
              {allTags.map((tag) => (
                <option key={tag} value={tag} className="capitalize">
                  {tag}
                </option>
              ))}
            </select>
          )}
          {/* Dropdown rather than pills: five statuses plus the type and
              reporter selects wrapped onto a second row at normal widths. */}
          <select
            value={statusFilter}
            onChange={(e) => { setStatusFilter(e.target.value as StatusChoice); setPage(1); setKeepVisibleId(null); setPendingStatus(null); }}
            className="rounded-lg border border-sand bg-white px-3 py-1.5 text-xs text-espresso outline-none transition-colors focus:border-terracotta"
          >
            <option value="all">All statuses ({countFor("all")})</option>
            {STATUS_ORDER.map((status) => (
              <option key={status} value={status} className="capitalize">
                {status.charAt(0).toUpperCase() + status.slice(1)} ({countFor(status)})
              </option>
            ))}
            <option value="archived">Archived ({countFor("archived")})</option>
          </select>
        </div>

      </div>

      <div className="p-5">
        {error && (
          <p className="mb-3 rounded-lg border border-terracotta/20 bg-terracotta-soft px-3 py-2 text-[11px] text-terracotta">
            {error}
          </p>
        )}


        {loading ? (
          <p className="py-8 text-center text-sm text-bark">Loading reports...</p>
        ) : visible.length === 0 ? (
          <div className="py-12 text-center">
            <p className="text-sm text-bark">
              {statusFilter === "archived" ? "Nothing archived yet." : "No reports match these filters."}
            </p>
          </div>
        ) : (
          <div className="space-y-2">
            {pageItems.map((report) => {
              const type = (report.report_type || "bug") as ReportType;
              const isOpen = expandedId === report.id;
              return (
                <div key={report.id} className="rounded-lg border border-sand bg-white">
                  <button
                    onClick={() => { setExpandedId(isOpen ? null : report.id); setKeepVisibleId(null); setPendingStatus(null); }}
                    className="flex w-full flex-wrap items-center gap-2 px-3 py-2.5 text-left transition-colors hover:bg-cream"
                  >
                    <span
                      className={`rounded-full border px-2 py-[1px] text-[9px] font-semibold capitalize ${TYPE_STYLES[type]}`}
                    >
                      {type}
                    </span>
                    <span
                      className={`rounded-full border px-2 py-[1px] text-[9px] font-semibold ${REPORT_URGENCY_STYLES[report.urgency || "important"]}`}
                    >
                      {REPORT_URGENCY_LABEL[report.urgency || "important"]}
                    </span>
                    <span className="text-[13px] font-semibold text-espresso">{report.title}</span>
                    {(report.tags ?? []).map((tag) => (
                      <span
                        key={tag}
                        className="shrink-0 rounded-full bg-slate-blue-soft px-1.5 py-[1px] text-[9px] font-semibold capitalize text-slate-blue"
                      >
                        {tag}
                      </span>
                    ))}
                    <span className="text-[11px] text-bark">
                      {report.full_name || report.username || "Unknown"}
                    </span>
                    {report.client_company && (
                      <span className="shrink-0 rounded-full border border-clay-rose/20 bg-clay-rose-soft px-1.5 py-[1px] text-[9px] font-semibold text-clay-rose">
                        Client · {report.client_company}
                      </span>
                    )}
                    <span className="text-[10px] text-stone">{formatWhen(report.created_at)}</span>
                    <span
                      className={`ml-auto rounded-full border px-2 py-[1px] text-[9px] font-semibold capitalize ${STATUS_STYLES[report.status]}`}
                    >
                      {report.status}
                    </span>
                    {report.handled_by_name && (
                      <span className="shrink-0 text-[10px] text-bark">
                        {report.handled_by_name}
                      </span>
                    )}
                  </button>

                  {isOpen && (
                    <div className="border-t border-parchment px-3 py-3">
                      <p className="whitespace-pre-wrap text-[12px] leading-relaxed text-espresso">
                        {report.description}
                      </p>

                      {(report.drive_file_ids?.length ?? 0) > 0 && (
                        <div className="mt-3 flex flex-wrap gap-2">
                          {report.drive_file_ids!.map((fileId, i) => (
                            <button
                              key={fileId}
                              type="button"
                              onClick={() =>
                                setLightbox({
                                  urls: (report.drive_file_ids ?? []).map(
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
                                alt="Attachment"
                                loading="lazy"
                                className="h-[72px] w-[96px] object-cover"
                              />
                            </button>
                          ))}
                        </div>
                      )}

                      {/* Existing single note, kept read-only: it predates the
                          thread and the portal has always shown it. */}
                      {report.admin_notes && (
                        <p className="mt-2 text-xs italic text-bark">&quot;{report.admin_notes}&quot;</p>
                      )}

                      <BugReportTagEditor
                        reportId={report.id}
                        tags={report.tags ?? []}
                        knownTags={allTags}
                        canEdit
                        onSaved={(next) =>
                          setReports((rs) =>
                            rs.map((r) => (r.id === report.id ? { ...r, tags: next } : r))
                          )
                        }
                      />

                      <div className="mt-2 flex items-center gap-2">
                        <span className="text-[10px] font-semibold uppercase tracking-wide text-walnut">
                          Urgency
                        </span>
                        {REPORT_URGENCY_ORDER.map((u) => (
                          <button
                            key={u}
                            disabled={updating[report.id] || (report.urgency || "important") === u}
                            onClick={() => updateUrgency(report.id, u)}
                            className={`rounded-lg px-3 py-1 text-[10px] font-semibold transition-colors disabled:opacity-50 ${
                              (report.urgency || "important") === u
                                ? "bg-sage text-white"
                                : "bg-stone/10 text-stone hover:bg-stone/20"
                            }`}
                          >
                            {REPORT_URGENCY_LABEL[u]}
                          </button>
                        ))}
                      </div>

                      <BugReportNotes
                        ref={(el) => { noteRefs.current[report.id] = el; }}
                        reportId={report.id}
                        currentUserId={currentUserId}
                        timezone={orgTimezone}
                        canDelete={report.status === "submitted"}
                      />

                      <div className="mt-3 flex items-center gap-2">
                        <span className="text-[10px] font-semibold uppercase tracking-wide text-walnut">
                          Status
                        </span>
                        {STATUS_ORDER.map((status) => (
                          <button
                            key={status}
                            disabled={updating[report.id] || report.status === status}
                            onClick={() => {
                              setKeepVisibleId(report.id);
                              if (status === "dismissed") {
                                setDismissReason("");
                                setDismissingId(report.id);
                                return;
                              }
                              // A note/screenshot left in the composer is what
                              // "proof of fix" looks like — hold the status
                              // change for an explicit "Save & Mark as ___"
                              // instead of applying it straight away, so it's
                              // never unclear whether that attachment went out.
                              const handle = noteRefs.current[report.id];
                              if (handle?.hasDraft()) {
                                setPendingStatus({ id: report.id, status });
                                return;
                              }
                              updateStatus(report.id, status);
                            }}
                            className={`rounded-lg px-3 py-1 text-[10px] font-semibold capitalize transition-colors disabled:opacity-50 ${
                              report.status === status
                                ? "bg-sage text-white"
                                : "bg-stone/10 text-stone hover:bg-stone/20"
                            }`}
                          >
                            {status}
                          </button>
                        ))}

                        <button
                          disabled={updating[report.id]}
                          onClick={() => { setKeepVisibleId(report.id); setArchived(report.id, !report.archived_at); }}
                          className="ml-auto rounded-lg bg-stone/10 px-3 py-1 text-[10px] font-semibold text-stone transition-colors hover:bg-stone/20 disabled:opacity-50"
                        >
                          {report.archived_at ? "Restore" : "Archive"}
                        </button>
                      </div>

                      {pendingStatus?.id === report.id && (
                        <div className="mt-2 rounded-lg border border-sand bg-cream p-2">
                          <p className="text-[11px] text-espresso">
                            Save the note and screenshot above as proof, then mark this{" "}
                            <span className="font-semibold capitalize">{pendingStatus.status}</span>?
                          </p>
                          <div className="mt-1.5 flex items-center gap-2">
                            <button
                              disabled={updating[report.id]}
                              onClick={async () => {
                                const { id, status } = pendingStatus;
                                if (!(await flushNoteDraft(id))) return;
                                await updateStatus(id, status);
                                setPendingStatus(null);
                              }}
                              className="rounded-lg bg-sage px-3 py-1 text-[11px] font-semibold text-white hover:bg-sage/90 disabled:opacity-50"
                            >
                              Save &amp; Mark as{" "}
                              {pendingStatus.status.charAt(0).toUpperCase() + pendingStatus.status.slice(1)}
                            </button>
                            <button
                              onClick={() => setPendingStatus(null)}
                              className="rounded-lg bg-stone/10 px-3 py-1 text-[11px] font-semibold text-stone hover:bg-stone/20"
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      )}

                      {dismissingId === report.id && (
                        <div className="mt-2 rounded-lg border border-sand bg-cream p-2">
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
                              disabled={!dismissReason.trim() || updating[report.id]}
                              onClick={async () => {
                                if (!(await flushNoteDraft(report.id))) return;
                                await updateStatus(report.id, "dismissed", dismissReason.trim());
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
                        <p className="mt-2 rounded-lg border border-stone/20 bg-stone/5 px-2 py-1.5 text-[11px] text-bark">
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

        {totalPages > 1 && (
          <div className="mt-4 flex items-center justify-between border-t border-parchment pt-3">
            <span className="text-[11px] text-bark">
              Showing {(safePage - 1) * PAGE_SIZE + 1}&ndash;
              {Math.min(safePage * PAGE_SIZE, visible.length)} of {visible.length}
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
      </div>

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
