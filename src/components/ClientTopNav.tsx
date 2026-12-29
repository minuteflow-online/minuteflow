"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { signOut } from "@/app/actions/auth";
import NotificationBell from "@/components/NotificationBell";
import AvatarUpload from "@/components/AvatarUpload";
import ReportIssueModal, { BugIcon } from "@/components/ReportIssueModal";
import MobileNavMenu from "@/components/MobileNavMenu";
import { getTimezoneAbbr } from "@/lib/utils";
import { fetchClientTeamContext } from "@/lib/clientTeamContext";

/*
 * The client area's top bar — a copy of the staff TopNav's look (same
 * sticky white bar, brand with the clock under it, tab pills, Report Bug,
 * name chip with photo and a Log out menu, bell), wired to the client's own
 * pages. Kept separate from TopNav because that one carries staff-only
 * behaviour (clock-out wizard, active-task checks) and staff links.
 */

const NAV_ITEMS: { label: string; href: string; exact?: boolean }[] = [
  { label: "Dashboard", href: "/client", exact: true },
  { label: "Productivity", href: "/client/productivity" },
  { label: "Insights", href: "/client/insights" },
  { label: "Portal", href: "/client/portal" },
  { label: "Admin", href: "/client/admin" },
];

function isNavActive(item: { href: string; exact?: boolean }, pathname: string): boolean {
  return item.exact ? pathname === item.href : pathname.startsWith(item.href);
}

/** Same clock as TopNav's, using the timezone the client's routes report. */
function Clock() {
  const [timezone, setTimezone] = useState("UTC");
  const [date, setDate] = useState("");
  const [time, setTime] = useState("");

  useEffect(() => {
    void fetchClientTeamContext().then((d) => {
      if (d?.timezone) setTimezone(d.timezone);
    });
  }, []);

  useEffect(() => {
    const abbr = getTimezoneAbbr(timezone);
    function updateClock() {
      const now = new Date();
      setDate(now.toLocaleDateString("en-US", { timeZone: timezone, weekday: "long", month: "long", day: "numeric" }));
      setTime(
        now.toLocaleTimeString("en-US", {
          timeZone: timezone,
          hour: "numeric",
          minute: "2-digit",
          second: "2-digit",
          hour12: true,
        }) +
          " " +
          abbr
      );
    }
    updateClock();
    const interval = setInterval(updateClock, 1000);
    return () => clearInterval(interval);
  }, [timezone]);

  if (!time) return null;

  return (
    <div className="flex flex-col leading-none">
      <span className="font-serif text-[10px] leading-tight text-stone">{date}</span>
      <span className="font-serif text-[11px] leading-none text-bark tabular-nums">{time}</span>
    </div>
  );
}

function DoorIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className={className}>
      <rect x="5" y="3" width="14" height="18" rx="1" />
      <circle cx="15" cy="12" r="1" fill="currentColor" stroke="none" />
    </svg>
  );
}

export default function ClientTopNav({
  fullName,
  avatarUrl: initialAvatarUrl,
  roleLabel,
  userId,
}: {
  fullName: string;
  avatarUrl: string | null;
  roleLabel: string;
  /** The signed-in client, from the server layout — handed to the bell. */
  userId?: string;
}) {
  const pathname = usePathname() ?? "";
  const [avatarUrl, setAvatarUrl] = useState<string | null>(initialAvatarUrl);
  const [showUserMenu, setShowUserMenu] = useState(false);
  const [showReportModal, setShowReportModal] = useState(false);

  return (
    <>
      <header className="sticky top-0 z-50 border-b border-sand bg-white">
        <div className="mx-auto flex h-14 max-w-7xl items-center justify-between gap-3 px-4 xl:px-6">
          {/* Left: Brand, with the clock tucked underneath it */}
          <div className="flex flex-col items-start gap-0.5">
            <Link href="/client" className="flex items-center gap-1">
              <span className="font-serif text-xl font-bold leading-none text-ink">
                Minute
                <span className="italic text-terracotta">Flow</span>
              </span>
            </Link>
            <Clock />
          </div>

          {/* Center: Tab navigation */}
          <nav className="hidden items-center gap-1 md:flex">
            {NAV_ITEMS.map((item) => {
              const isActive = isNavActive(item, pathname);
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  className={`whitespace-nowrap rounded-md px-1.5 py-1.5 text-[13px] font-medium transition-colors xl:px-3 xl:text-sm ${
                    isActive ? "bg-terracotta-soft text-terracotta" : "text-bark hover:bg-parchment hover:text-espresso"
                  }`}
                >
                  {item.label}
                </Link>
              );
            })}
          </nav>

          {/* Right: Report button, user chip (dropdown: log out), bell */}
          <div className="flex items-center gap-2 xl:gap-3">
            <button
              type="button"
              onClick={() => setShowReportModal(true)}
              title="Report a bug or request a feature"
              className="hidden cursor-pointer items-center md:flex gap-1.5 rounded-full border border-terracotta/30 bg-terracotta-soft px-3 py-1.5 text-[11px] font-semibold text-terracotta transition-colors hover:bg-terracotta hover:text-white"
            >
              <BugIcon className="h-3.5 w-3.5 shrink-0" />
              {/* Icon only below xl, name below lg — same as the staff bar, so tablets don't scroll sideways */}
              <span className="hidden whitespace-nowrap xl:inline">Report Bug / Idea</span>
            </button>

            <div className="relative flex items-center gap-2 rounded-full bg-parchment py-1 pl-1 pr-3">
              <AvatarUpload avatarUrl={avatarUrl} fullName={fullName} size={28} onUploaded={setAvatarUrl} />
              <button
                type="button"
                onClick={() => setShowUserMenu((o) => !o)}
                className="flex cursor-pointer items-center gap-1.5"
              >
                <div className="hidden lg:block text-left whitespace-nowrap">
                  <p className="text-xs font-medium text-espresso leading-tight">{fullName}</p>
                  <p className="text-[10px] text-bark leading-tight">{roleLabel}</p>
                </div>
                <DoorIcon className="h-3.5 w-3.5 shrink-0 text-bark" />
              </button>

              {showUserMenu && (
                <>
                  <div className="fixed inset-0 z-40" onClick={() => setShowUserMenu(false)} />
                  <div className="absolute right-0 top-full z-50 mt-1 w-40 rounded-xl border border-sand bg-white py-1 shadow-lg">
                    <form action={signOut}>
                      <button
                        type="submit"
                        className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-[13px] text-espresso transition-colors hover:bg-parchment"
                      >
                        <DoorIcon className="h-4 w-4 text-bark" />
                        Log out
                      </button>
                    </form>
                  </div>
                </>
              )}
            </div>

            <NotificationBell initialUserId={userId} />

            <MobileNavMenu
              items={NAV_ITEMS.map((item) => ({ label: item.label, href: item.href, active: isNavActive(item, pathname) }))}
              onReport={() => setShowReportModal(true)}
            />
          </div>
        </div>
      </header>

      <ReportIssueModal open={showReportModal} onClose={() => setShowReportModal(false)} />
    </>
  );
}
