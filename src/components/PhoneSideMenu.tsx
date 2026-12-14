"use client";

/*
 * Side menus (Admin panels, Portals) on phones. Below `md` the menu is hidden
 * and a "Menu · <current page>" button at the top of the content slides it in
 * from the left over the page; picking a page closes it again. From `md` up
 * the menu sits beside the content exactly as before.
 *
 * Usage, in a page that owns `menuOpen` state:
 *   <aside className={`w-56 shrink-0 flex-col ... ${phoneDrawerClass(menuOpen)}`}>
 *   <PhoneDrawerBackdrop open={menuOpen} onClose={() => setMenuOpen(false)} />
 *   <PhoneMenuButton label={currentTabLabel} onClick={() => setMenuOpen(true)} />
 * and call setMenuOpen(false) wherever a menu item is picked.
 */

/** Positioning for the side menu: a drawer on phones, in place from `md` up. Supplies `flex`. */
export function phoneDrawerClass(open: boolean): string {
  return open
    ? "fixed inset-y-0 left-0 z-[60] flex overflow-y-auto shadow-xl md:static md:z-auto md:overflow-visible md:shadow-none"
    : "hidden md:flex";
}

/** Dims the page behind the open drawer; a tap closes it. Phones only. */
export function PhoneDrawerBackdrop({ open, onClose }: { open: boolean; onClose: () => void }) {
  if (!open) return null;
  return <div className="fixed inset-0 z-[55] bg-black/30 md:hidden" onClick={onClose} aria-hidden="true" />;
}

/** Opens the drawer, naming the page you're on. Phones only. */
export function PhoneMenuButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="mb-4 flex w-full cursor-pointer items-center gap-2 rounded-lg border border-sand bg-white px-3 py-2.5 text-left text-[13px] font-semibold text-espresso transition-colors hover:bg-cream md:hidden"
    >
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="h-4 w-4 shrink-0 text-bark">
        <path d="M4 7h16M4 12h16M4 17h16" />
      </svg>
      <span className="text-bark">Menu</span>
      <span className="text-stone">·</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="h-4 w-4 shrink-0 text-bark">
        <path d="M9 6l6 6-6 6" />
      </svg>
    </button>
  );
}
