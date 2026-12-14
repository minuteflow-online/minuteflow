"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

/**
 * The centred tab switcher under the top bar — the same markup as the staff
 * ProductivitySubNav / MonitoringSubNav, for the client's own pages.
 */
export default function ClientSubNav({
  tabs,
}: {
  tabs: { label: string; href: string; exact?: boolean }[];
}) {
  const pathname = usePathname() ?? "";

  return (
    <div className="mb-6 flex justify-center">
      <nav className="inline-flex max-w-full items-center gap-1 overflow-x-auto rounded-lg border border-sand bg-parchment/40 p-1 [scrollbar-width:none]">
        {tabs.map((tab) => {
          const isActive = tab.exact ? pathname === tab.href : pathname.startsWith(tab.href);
          return (
            <Link
              key={tab.href}
              href={tab.href}
              className={`shrink-0 whitespace-nowrap rounded-md px-3 py-1.5 text-sm font-semibold transition-colors md:px-4 ${
                isActive ? "bg-white text-espresso shadow-sm" : "text-stone hover:text-espresso"
              }`}
            >
              {tab.label}
            </Link>
          );
        })}
      </nav>
    </div>
  );
}
