import { Link } from "@tanstack/react-router";
import { cn } from "@/lib/utils";
import { LIBRARY_TABS, type LibraryTab } from "./last-tab";

/** The strip under the Library header: the Tabs look, but each tab is a place, so each is a link. */
export function LibraryTabs({ current }: { current: LibraryTab }) {
  return (
    <nav
      aria-label="Library"
      className="flex h-10 shrink-0 gap-1 overflow-x-auto border-b px-4 md:px-6"
    >
      {LIBRARY_TABS.map((tab) => (
        <Link
          key={tab.id}
          to={tab.to}
          aria-current={tab === current ? "page" : undefined}
          // The router's own marking follows the address, which moves before the page does.
          activeProps={{ "aria-current": tab === current ? "page" : undefined }}
          className={cn(
            "relative flex shrink-0 items-center px-2 text-sm font-medium transition-colors duration-150 after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 focus-visible:-outline-offset-2",
            tab === current
              ? "text-foreground after:bg-foreground"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {tab.label}
        </Link>
      ))}
    </nav>
  );
}
