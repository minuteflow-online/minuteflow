"use client";

import Link from "next/link";
import { useState, type ReactNode } from "react";
import { BugIcon } from "@/components/ReportIssueModal";

/*
 * The phone version of the top bar's page links (below `md`). A menu button
 * opens a panel under the bar with the same links, anything extra the bar
 * moves in on phones (children), and Report Bug / Idea. On wider screens the
 * bar shows its links inline and this renders nothing. Shared by the staff
 * TopNav and the client ClientTopNav; styling copies their own pills and the
 * Log out menu's card.
 */

export type MobileNavItem = { label: string; href: string; active: boolean };

function MenuIcon({ open }: { open: boolean }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="h-5 w-5">
      {open ? (
        <path d="M6 6l12 12M18 6L6 18" />
      ) : (
        <path d="M4 7h16M4 12h16M4 17h16" />
      )}
    </svg>
  );
}

export default function MobileNavMenu({
  items,
  onReport,
  children,
}: {
  items: MobileNavItem[];
  onReport: () => void;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);

  return (
    <div className="md:hidden">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-label={open ? "Close menu" : "Open menu"}
        aria-expanded={open}
        className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-lg text-bark transition-colors hover:bg-parchment hover:text-espresso"
      >
        <MenuIcon open={open} />
      </button>

      {open && (
        <>
          <div className="fixed inset-0 top-14 z-40 bg-black/20" onClick={close} />
          {/* Positioned against the sticky header, so it hangs just below the bar. */}
          <div className="absolute inset-x-0 top-full z-50 max-h-[calc(100dvh-3.5rem)] overflow-y-auto border-b border-sand bg-white px-4 py-3 shadow-lg">
            <nav className="flex flex-col gap-1">
              {items.map((item) => (
                <Link
                  key={item.href}
                  href={item.href}
                  onClick={close}
                  className={`rounded-md px-3 py-2.5 text-sm font-medium transition-colors ${
                    item.active ? "bg-terracotta-soft text-terracotta" : "text-bark hover:bg-parchment hover:text-espresso"
                  }`}
                >
                  {item.label}
                </Link>
              ))}
            </nav>

            {/* empty:hidden — an extra like the "Working for" switcher can render nothing. */}
            {children && <div className="mt-3 border-t border-parchment pt-3 empty:hidden">{children}</div>}

            <div className="mt-3 border-t border-parchment pt-3">
              <button
                type="button"
                onClick={() => {
                  close();
                  onReport();
                }}
                className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-full border border-terracotta/30 bg-terracotta-soft px-3 py-2 text-[12px] font-semibold text-terracotta transition-colors hover:bg-terracotta hover:text-white"
              >
                <BugIcon className="h-3.5 w-3.5 shrink-0" />
                Report Bug / Idea
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
