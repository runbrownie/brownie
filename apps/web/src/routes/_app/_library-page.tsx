import { createFileRoute, Outlet, useChildMatches } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { KitsHeader } from "@/features/kits/kits-header";
import { LIBRARY_TABS, useRememberLibraryTab } from "@/features/library/last-tab";
import { LibraryTabs } from "@/features/library/library-tabs";
import { ProfilesHeader } from "@/features/profiles/profiles-header";
import { SkillsHeader } from "@/features/skills/skills-header";

// The frame of the three lists: the header (its actions are the tab's) and the tab strip, which stays mounted from
// tab to tab, so a tab chosen from the keyboard keeps focus. Detail pages sit outside it.
export const Route = createFileRoute("/_app/_library-page")({ component: LibraryPage });

const HEADERS = { profiles: ProfilesHeader, kits: KitsHeader, skills: SkillsHeader } as const;

function LibraryPage() {
  // The list on screen, whose actions these are: the address moves as soon as a tab is clicked.
  const id = useChildMatches({
    select: (matches) => LIBRARY_TABS.find((t) => matches[0]?.fullPath === `${t.to}/`)?.id,
  });
  const tab = LIBRARY_TABS.find((t) => t.id === id) ?? LIBRARY_TABS[0];
  const remember = useRememberLibraryTab();
  useEffect(() => {
    if (id !== undefined) remember(tab);
  }, [id, tab, remember]);
  const [below, setBelow] = useState<HTMLElement | null>(null);
  const Header = HEADERS[tab.id];
  return (
    <>
      <Header below={below} />
      <LibraryTabs />
      {/* What a narrow header has no room for, on the header's own gutters. */}
      <div ref={setBelow} className="@container px-4 md:px-6" />
      {/* The loading screen fills its nearest positioned box: this one, so a slow list never covers the tabs. */}
      <div className="relative flex-1">
        <Outlet />
      </div>
    </>
  );
}
