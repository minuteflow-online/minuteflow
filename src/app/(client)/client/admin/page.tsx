"use client";

import { Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import ClientAdminOverview from "@/components/ClientAdminOverview";
import ClientLiveTeamMonitor from "@/components/ClientLiveTeamMonitor";
import ClientScreenshotsPanel from "@/components/ClientScreenshotsPanel";
import ClientOrgTeamPanel from "@/components/ClientOrgTeamPanel";
import ClientOrgTasksPanel from "@/components/ClientOrgTasksPanel";
import ClientAssignTaskPanel from "@/components/ClientAssignTaskPanel";
import ClientBugReportsPanel from "@/components/ClientBugReportsPanel";
import ClientBroadcastsPanel from "@/components/ClientBroadcastsPanel";
import ClientResetVaPasswordPanel from "@/components/ClientResetVaPasswordPanel";
import ClientResourcesPanel from "@/components/ClientResourcesPanel";
import ClientVaRequestsPanel from "@/components/ClientVaRequestsPanel";
import ClientVaFeedbackPanel from "@/components/ClientVaFeedbackPanel";
import ClientTaskBankPanel from "@/components/ClientTaskBankPanel";
import ClientTeamPerformance from "@/components/ClientTeamPerformance";
import ClientBillingPanel from "@/components/ClientBillingPanel";
import { getTimezoneAbbr } from "@/lib/utils";
import { PhoneDrawerBackdrop, PhoneMenuButton, phoneDrawerClass } from "@/components/PhoneSideMenu";
import { fetchClientTeamContext } from "@/lib/clientTeamContext";

/*
 * The client's Admin page, in the same shell as the real Admin panel
 * ((admin)/admin/page.tsx): dark sidebar with an ADMIN / TEAM switch, grouped
 * tabs with the same icons, a "Back to Dashboard" foot, and a content area
 * headed by the tab's name. A client only gets the tabs that exist for their
 * own team; everything inside is scoped to their org by the client-admin
 * routes.
 */

type ClientAdminTab = "overview" | "screenshots" | "projects" | "billing" | "team" | "task_assignments" | "va_resources" | "va_feedback" | "va_requests" | "va_broadcasts" | "va_onboarding" | "bug_reports" | "reset_va_password";
type Section = "admin" | "team";

// Icons copied from the real Admin panel's SIDEBAR_TABS so the two match.
const TABS: Record<ClientAdminTab, { label: string; subtitle: string; icon: React.ReactNode }> = {
  overview: {
    label: "Overview",
    subtitle: "Monitor your team's activity",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <rect x="3" y="3" width="7" height="7" rx="1" />
        <rect x="14" y="3" width="7" height="7" rx="1" />
        <rect x="3" y="14" width="7" height="7" rx="1" />
        <rect x="14" y="14" width="7" height="7" rx="1" />
      </svg>
    ),
  },
  screenshots: {
    label: "Screenshots",
    subtitle: "View your team's screenshots on your tasks",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <rect x="3" y="3" width="18" height="18" rx="2" />
        <circle cx="8.5" cy="8.5" r="1.5" />
        <polyline points="21 15 16 10 5 21" />
      </svg>
    ),
  },
  projects: {
    label: "Projects & Tasks",
    subtitle: "Your projects and the tasks you hand out often",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z" />
        <line x1="12" y1="11" x2="12" y2="17" />
        <line x1="9" y1="14" x2="15" y2="14" />
      </svg>
    ),
  },
  team: {
    label: "Team Management",
    subtitle: "Manage your co-admins, VAs, and their team roles",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4-4v2" />
        <circle cx="9" cy="7" r="4" />
        <path d="M23 21v-2a4 4 0 00-3-3.87" />
        <path d="M16 3.13a4 4 0 010 7.75" />
      </svg>
    ),
  },
  task_assignments: {
    label: "Task Assignments",
    subtitle: "Assign tasks to your VAs and track their progress",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2" />
        <rect x="9" y="3" width="6" height="4" rx="1" />
        <path d="M9 12l2 2 4-4" />
      </svg>
    ),
  },
  va_resources: {
    label: "VA Resources",
    subtitle: "SOPs, guides and links for your VAs",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d="M12 2L2 7l10 5 10-5-10-5z" />
        <path d="M2 17l10 5 10-5" />
        <path d="M2 12l10 5 10-5" />
      </svg>
    ),
  },
  va_feedback: {
    label: "VA Feedback",
    subtitle: "Feedback your VAs send you",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z" />
      </svg>
    ),
  },
  billing: {
    label: "Billing",
    subtitle: "Invoices from MinuteFlow — what's paid and what you still owe",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z" />
        <path d="M14 2v6h6M16 13H8M16 17H8M10 9H8" />
      </svg>
    ),
  },
  va_requests: {
    label: "Requests",
    subtitle: "Time off and other requests from your VAs",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d="M9 11l3 3L22 4" />
        <path d="M21 12v7a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2h11" />
      </svg>
    ),
  },
  va_broadcasts: {
    label: "Broadcasts",
    subtitle: "Send broadcasts, memos, and announcements to your team",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d="M22 12h-4l-3 9L9 3l-3 9H2" />
      </svg>
    ),
  },
  va_onboarding: {
    label: "Onboarding",
    subtitle: "What new VAs see on their Start Here page",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d="M12 2L2 7l10 5 10-5-10-5z" />
        <path d="M2 17l10 5 10-5" />
        <path d="M2 12l10 5 10-5" />
      </svg>
    ),
  },
  bug_reports: {
    label: "Bugs & Requests",
    subtitle: "Report a bug or request a feature for MinuteFlow",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d="M12 2a4 4 0 014 4v1H8V6a4 4 0 014-4z" />
        <path d="M5 10h14M12 7v12M6 10v4a6 6 0 0012 0v-4" />
      </svg>
    ),
  },
  reset_va_password: {
    label: "Reset VA Password",
    subtitle: "Email a VA you added a link to choose a new password",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d="M15 7a3 3 0 10-5.24 2H9a2 2 0 00-2 2v2h10v-2a2 2 0 00-2-2h-.76A2.99 2.99 0 0015 7z" />
        <path d="M12 13v4" />
        <path d="M10.5 15h3" />
      </svg>
    ),
  },
};

type Group = { id: string; label?: string; tabs: ClientAdminTab[] };

const GROUPS: Record<Section, Group[]> = {
  admin: [
    { id: "pinned", tabs: ["overview"] },
    { id: "activity", label: "Activity", tabs: ["screenshots"] },
    { id: "work", label: "Work", tabs: ["projects"] },
    { id: "billing", label: "Billing", tabs: ["billing"] },
  ],
  team: [{ id: "team", label: "Team", tabs: ["team", "task_assignments", "va_resources", "va_feedback", "va_requests", "va_broadcasts", "va_onboarding", "bug_reports", "reset_va_password"] }],
};

const SECTION_OF: Record<ClientAdminTab, Section> = {
  overview: "admin",
  screenshots: "admin",
  projects: "admin",
  billing: "admin",
  team: "team",
  task_assignments: "team",
  va_resources: "team",
  va_feedback: "team",
  va_requests: "team",
  va_broadcasts: "team",
  va_onboarding: "team",
  bug_reports: "team",
  reset_va_password: "team",
};

const isClientAdminTab = (v: string | null): v is ClientAdminTab => !!v && v in SECTION_OF;

// useSearchParams needs a Suspense boundary; ?tab=team etc. opens that tab
// (e.g. the "Invite a VA" link on an empty task form).
export default function ClientAdminPage() {
  return (
    <Suspense>
      <ClientAdminFromUrl />
    </Suspense>
  );
}

// Keyed on ?tab= so a link to another tab (from inside this page too)
// actually switches to it.
function ClientAdminFromUrl() {
  const tabParam = useSearchParams().get("tab");
  const initialTab: ClientAdminTab = isClientAdminTab(tabParam) ? tabParam : "overview";
  return <ClientAdminPanel key={initialTab} initialTab={initialTab} />;
}

function ClientAdminPanel({ initialTab }: { initialTab: ClientAdminTab }) {
  const [activeTab, setActiveTab] = useState<ClientAdminTab>(initialTab);
  const [section, setSection] = useState<Section>(SECTION_OF[initialTab]);
  // Phones: the side menu is a drawer (PhoneSideMenu); picking a tab closes it.
  const [menuOpen, setMenuOpen] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set(["activity", "work", "billing", "team"]));
  const [refreshKey, setRefreshKey] = useState(0);
  // Also served at /manage-client to a co-admin from their own account, whose home is the staff dashboard.
  const homeHref = usePathname()?.startsWith("/manage-client") ? "/dashboard" : "/client";
  const [timezone, setTimezone] = useState("UTC");
  const [clock, setClock] = useState("");

  useEffect(() => {
    void fetchClientTeamContext().then((d) => {
      if (d?.timezone) setTimezone(d.timezone);
    });
  }, []);

  // Same clock as the real Admin panel's sidebar.
  useEffect(() => {
    function updateClock() {
      setClock(
        new Date().toLocaleTimeString("en-US", { timeZone: timezone, hour: "numeric", minute: "2-digit", hour12: true }) +
          " " +
          getTimezoneAbbr(timezone)
      );
    }
    updateClock();
    const interval = setInterval(updateClock, 1000);
    return () => clearInterval(interval);
  }, [timezone]);

  const openTab = (tab: ClientAdminTab) => {
    setActiveTab(tab);
    setSection(SECTION_OF[tab]);
    setMenuOpen(false);
  };

  const switchSection = (next: Section) => {
    setSection(next);
    const first = GROUPS[next].flatMap((g) => g.tabs)[0];
    if (first && SECTION_OF[activeTab] !== next) setActiveTab(first);
  };

  const tabButton = (tab: ClientAdminTab, nested: boolean) => {
    const isActive = activeTab === tab;
    return (
      <button
        key={tab}
        onClick={() => openTab(tab)}
        className={`w-full flex items-center gap-2.5 rounded-lg px-3 ${nested ? "py-2 pl-4" : "py-2.5"} text-left text-[13px] font-medium transition-all cursor-pointer ${
          isActive ? "bg-terracotta text-white" : "text-white/70 hover:bg-white/10 hover:text-white"
        }`}
      >
        {TABS[tab].icon}
        <span className="flex-1">{TABS[tab].label}</span>
      </button>
    );
  };

  return (
    <div className="flex min-h-[calc(100vh-57px)]">
      {/* ── Left Sidebar (same as the real Admin panel) ── */}
      <PhoneDrawerBackdrop open={menuOpen} onClose={() => setMenuOpen(false)} />
      <aside className={`w-[220px] shrink-0 bg-[#3d2b1f] flex-col ${phoneDrawerClass(menuOpen)}`}>
        <div className="px-4 py-4 border-b border-white/10">
          <h2 className="text-sm font-bold text-white tracking-wide">Admin Panel</h2>
          <p className="mt-0.5 text-[10px] text-white/50">{clock}</p>
          <div className="mt-3 flex rounded-lg bg-black/25 p-0.5">
            {(["admin", "team"] as const).map((s) => (
              <button
                key={s}
                onClick={() => switchSection(s)}
                className={`flex-1 rounded-md py-1.5 text-[11px] font-semibold tracking-wide transition-all ${
                  section === s ? "bg-terracotta text-white shadow-sm" : "text-white/50 hover:text-white/80"
                }`}
              >
                {s.toUpperCase()}
              </button>
            ))}
          </div>
        </div>

        <nav className="flex-1 py-2 px-2 overflow-y-auto">
          {GROUPS[section].map((group) => {
            if (!group.label) return group.tabs.map((tab) => tabButton(tab, false));

            const isExpanded = expanded.has(group.id);
            const hasActiveTab = group.tabs.includes(activeTab);
            return (
              <div key={group.id} className="mt-2">
                <button
                  onClick={() =>
                    setExpanded((prev) => {
                      const next = new Set(prev);
                      if (next.has(group.id)) next.delete(group.id);
                      else next.add(group.id);
                      return next;
                    })
                  }
                  className={`w-full flex items-center gap-2 rounded-lg px-3 py-1.5 text-left text-[10px] font-semibold uppercase tracking-wider transition-all cursor-pointer ${
                    hasActiveTab && !isExpanded
                      ? "text-terracotta hover:bg-white/10"
                      : "text-white/40 hover:text-white/70 hover:bg-white/5"
                  }`}
                >
                  <span className="flex-1">{group.label}</span>
                  <svg
                    className={`h-3 w-3 transition-transform ${isExpanded ? "rotate-180" : ""}`}
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.5"
                  >
                    <polyline points="6 9 12 15 18 9" />
                  </svg>
                </button>
                {isExpanded && <div className="mt-0.5 space-y-0.5">{group.tabs.map((tab) => tabButton(tab, true))}</div>}
              </div>
            );
          })}
        </nav>

        <div className="px-3 py-3 border-t border-white/10">
          <Link
            href={homeHref}
            className="flex items-center gap-2 rounded-lg px-3 py-2 text-[12px] text-white/60 transition-all hover:bg-white/10 hover:text-white"
          >
            <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
              <polyline points="15 18 9 12 15 6" />
            </svg>
            Back to Dashboard
          </Link>
        </div>
      </aside>

      {/* ── Main Content Area ── */}
      <div className="flex-1 min-w-0 bg-cream">
        <div className="mx-auto max-w-6xl px-4 py-4 md:px-6 md:py-6">
          <PhoneMenuButton label={TABS[activeTab].label} onClick={() => setMenuOpen(true)} />
          <div className="mb-6 flex items-center justify-between">
            <div>
              <h1 className="font-serif text-2xl font-bold text-espresso">{TABS[activeTab].label}</h1>
              <p className="mt-0.5 text-[13px] text-bark">{TABS[activeTab].subtitle}</p>
            </div>
            {/* Overview: Capture All Now, like staff (its Refresh sits in the Live Team Monitor card). */}
            {activeTab === "overview" ? (
              <CaptureAllNow onDone={() => setRefreshKey((k) => k + 1)} />
            ) : (
              <button
                onClick={() => setRefreshKey((k) => k + 1)}
                className="px-3 py-1.5 rounded-lg border border-sand bg-white text-[11px] font-semibold text-walnut hover:border-terracotta hover:text-terracotta transition-colors"
              >
                ↻ Refresh
              </button>
            )}
          </div>

          {activeTab === "overview" && (
            <div className="space-y-6">
              <ClientAdminOverview refreshKey={refreshKey} />
              {/* Same framing as the staff Overview's Live Team Monitor */}
              <div className="rounded-xl border border-sand bg-white">
                <div className="flex items-center justify-between border-b border-parchment px-5 py-4">
                  <h2 className="text-sm font-bold text-espresso">Live Team Monitor</h2>
                  <button
                    onClick={() => setRefreshKey((k) => k + 1)}
                    className="rounded-md bg-sand px-3 py-1 text-[11px] font-medium text-espresso hover:bg-parchment transition-colors"
                  >
                    ↻ Refresh
                  </button>
                </div>
                <div className="p-4">
                  <ClientLiveTeamMonitor key={refreshKey} />
                </div>
              </div>
              <ClientTeamPerformance key={`perf-${refreshKey}`} />
            </div>
          )}
          {activeTab === "screenshots" && <ClientScreenshotsPanel key={refreshKey} />}
          {activeTab === "projects" && <ClientTaskBankPanel key={refreshKey} />}
          {activeTab === "billing" && <ClientBillingPanel key={refreshKey} />}
          {activeTab === "team" && <ClientOrgTeamPanel key={refreshKey} />}
          {activeTab === "va_resources" && <ClientResourcesPanel key={refreshKey} />}
          {activeTab === "va_feedback" && <ClientVaFeedbackPanel key={refreshKey} />}
          {activeTab === "va_requests" && <ClientVaRequestsPanel key={refreshKey} />}
          {activeTab === "va_broadcasts" && <ClientBroadcastsPanel key={refreshKey} />}
          {activeTab === "va_onboarding" && <ClientBroadcastsPanel key={`onboarding-${refreshKey}`} categories={["onboarding"]} />}
          {activeTab === "bug_reports" && <ClientBugReportsPanel key={refreshKey} />}
          {activeTab === "reset_va_password" && <ClientResetVaPasswordPanel key={refreshKey} />}
          {activeTab === "task_assignments" && (
            <div className="space-y-5">
              <ClientAssignTaskPanel onAssigned={() => setRefreshKey((k) => k + 1)} />
              <ClientOrgTasksPanel key={refreshKey} />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** Staff Overview's "Capture All Now", for this client: a screenshot from every
 *  VA who is working on this client's task right now (others are skipped —
 *  the capture route refuses them anyway). */
function CaptureAllNow({ onDone }: { onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const run = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch("/api/client-admin/team-monitor", { cache: "no-store" });
      const d = (await res.json().catch(() => ({}))) as { members?: { profile: { id: string }; status: string; workingForOrg?: boolean }[] };
      const targets = (d.members ?? []).filter((m) => m.status === "live" && m.workingForOrg);
      await Promise.all(
        targets.map((m) =>
          fetch("/api/client-admin/capture-now", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ targetUserId: m.profile.id }),
          })
        )
      );
      setMsg(targets.length ? `Requested from ${targets.length} VA${targets.length === 1 ? "" : "s"}.` : "Nobody is on your work right now.");
      onDone();
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="flex items-center gap-2">
      {msg && <span className="text-[11px] text-stone">{msg}</span>}
      <button
        onClick={run}
        disabled={busy}
        className="rounded-lg bg-terracotta px-4 py-2 text-[13px] font-semibold text-white transition-all hover:bg-[#a85840] disabled:opacity-50"
      >
        {busy ? "Capturing…" : "Capture All Now"}
      </button>
    </span>
  );
}
