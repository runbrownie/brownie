import { Link } from "@tanstack/react-router";
import { LIBRARY_TABS } from "./last-tab";

/** The strip under the Library header: the Tabs look, but each tab is a place, so each is a link. */
export function LibraryTabs() {
  return (
    <nav
      aria-label="Library"
      className="flex h-10 shrink-0 gap-1 overflow-x-auto border-b px-4 md:px-6"
    >
      {LIBRARY_TABS.map((tab) => (
        <Link
          key={tab.id}
          to={tab.to}
          className="relative flex shrink-0 items-center px-2 text-sm font-medium transition-colors duration-150 after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 focus-visible:-outline-offset-4"
          // The router sets aria-current on the same link: as in the sidebar, it follows the address at once.
          activeProps={{ className: "text-foreground after:bg-foreground" }}
          inactiveProps={{ className: "text-muted-foreground hover:text-foreground" }}
        >
          {tab.label}
        </Link>
      ))}
    </nav>
  );
}
