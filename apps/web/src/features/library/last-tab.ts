import { readPref, usePref } from "@/lib/prefs";

/** The Library page's tabs, in order. */
export const LIBRARY_TABS = [
  { id: "profiles", to: "/profiles", label: "Profiles" },
  { id: "kits", to: "/kits", label: "Kits" },
  { id: "skills", to: "/skills", label: "Skills" },
] as const;

export type LibraryTab = (typeof LIBRARY_TABS)[number];

const KEY = "bwn-library-tab";
const tabOf = (raw: string | null) => LIBRARY_TABS.find((t) => t.id === raw);

/** The tab this browser used last; Profiles at first, or when the stored value is no tab. */
export const lastLibraryTab = (): LibraryTab => tabOf(readPref(KEY)) ?? LIBRARY_TABS[0];

/** Whether the page is one of the three lists. Opening `/library` from one replaces it: the page would otherwise be in
 *  the history twice, and Back would seem to do nothing. */
export const isLibraryList = (pathname: string) => LIBRARY_TABS.some((t) => t.to === pathname);

/** The setter that remembers the tab. */
export const useRememberLibraryTab = () =>
  usePref<LibraryTab>(KEY, LIBRARY_TABS[0], tabOf, (t) => t.id)[1];
