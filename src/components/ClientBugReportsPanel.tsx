"use client";

import { useEffect, useState } from "react";
import ReportIssueModal, {
  BugIcon,
  REPORT_STATUS_LABEL,
  REPORT_TYPE_LABEL,
  REPORT_URGENCY_LABEL,
  REPORT_URGENCY_STYLES,
  type ReportType,
  type ReportUrgency,
} from "@/components/ReportIssueModal";

// The client's own bug reports and feature requests — what they sent from
// "Report Bug / Idea" and where each one stands. GET /api/bug-reports returns
// only the caller's own reports for anyone who isn't a reviewer, and the
// bug_reports table's client rule (client_own_bug_reports_only) enforces the
// same. Badge colours match BugReportsAdminTab.

type Report = {
  id: number;
  title: string;
  description: string;
  status: string;
  report_type: ReportType | null;
  urgency: ReportUrgency | null;
  dismiss_reason: string | null;
  created_at: string;
};

const STATUS_STYLES: Record<string, string> = {
  submitted: "bg-amber-soft text-amber border-amber-200",
  testing: "bg-slate-blue-soft text-slate-blue border-slate-blue/20",
  fixed: "bg-sage-soft text-sage border-sage/20",
  dismissed: "bg-stone/10 text-stone border-stone/20",
};

const BADGE = "text-[10px] font-semibold px-2 py-[2px] rounded-full border";

export default function ClientBugReportsPanel() {
  const [reports, setReports] = useState<Report[] | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [showModal, setShowModal] = useState(false);
  const [openId, setOpenId] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/bug-reports", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : { reports: [] }))
      .then((d: { reports?: Report[] }) => {
        if (!cancelled) setReports(d.reports ?? []);
      })
      .catch(() => {
        if (!cancelled) setReports([]);
      });
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <p className="text-[12px] text-stone">Bugs you&apos;ve reported and features you&apos;ve asked for, and where each one stands.</p>
        <button
          onClick={() => setShowModal(true)}
          className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-terracotta text-white text-[11px] font-semibold hover:bg-terracotta/90 transition-colors"
        >
          <BugIcon className="h-3.5 w-3.5" />
          Report Bug / Idea
        </button>
      </div>

      <div className="rounded-xl border border-sand bg-white p-4 space-y-3">
        <h3 className="text-xs font-bold text-espresso uppercase tracking-wide">Your Reports</h3>
        {reports === null ? (
          <div className="flex items-center gap-2 py-4 text-sm text-stone">
            <div className="h-4 w-4 rounded-full border-2 border-sand border-t-terracotta animate-spin" />
            Loading...
          </div>
        ) : reports.length === 0 ? (
          <p className="text-[12px] text-stone">Nothing reported yet. Use &quot;Report Bug / Idea&quot; when something breaks or you have an idea.</p>
        ) : (
          <div className="space-y-2">
            {reports.map((r) => {
              const type: ReportType = r.report_type === "feature" ? "feature" : "bug";
              const statusLabel = REPORT_STATUS_LABEL[type][r.status] ?? r.status;
              const isOpen = openId === r.id;
              // Only the reason given when a report is dismissed is meant for the
              // person who filed it; admin_notes are the reviewers' own.
              const note = r.status === "dismissed" ? r.dismiss_reason : null;
              return (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => setOpenId(isOpen ? null : r.id)}
                  className="w-full text-left flex flex-col gap-1.5 py-2.5 px-3 rounded-lg border border-sand bg-white hover:bg-cream transition-colors"
                >
                  <div className="flex items-start justify-between gap-2">
                    <span className="text-[13px] font-semibold text-espresso leading-tight">{r.title}</span>
                    <span className={`${BADGE} shrink-0 ${STATUS_STYLES[r.status] ?? STATUS_STYLES.submitted}`}>{statusLabel}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-stone/80">
                    <span className={`${BADGE} bg-stone/10 text-stone border-stone/20`}>{REPORT_TYPE_LABEL[type]}</span>
                    {r.urgency && (
                      <span className={`${BADGE} ${REPORT_URGENCY_STYLES[r.urgency]}`}>{REPORT_URGENCY_LABEL[r.urgency]}</span>
                    )}
                    <span>
                      {new Date(r.created_at).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}
                    </span>
                  </div>
                  {isOpen && (
                    <div className="pt-1 space-y-2">
                      <p className="text-[12px] text-espresso whitespace-pre-wrap">{r.description}</p>
                      {note && (
                        <div className="rounded-lg bg-parchment px-3 py-2">
                          <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase">Reply from MinuteFlow</p>
                          <p className="mt-0.5 text-[12px] text-espresso whitespace-pre-wrap">{note}</p>
                        </div>
                      )}
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </div>

      <ReportIssueModal
        open={showModal}
        onClose={() => setShowModal(false)}
        onSubmitted={() => setReloadKey((k) => k + 1)}
      />
    </div>
  );
}
