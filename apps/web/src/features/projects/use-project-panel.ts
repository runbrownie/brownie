import { type RefObject, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { DRILL_BELOW_REM, watchWidth } from "@/features/files/use-drill";
import { MOBILE, useMedia } from "@/lib/breakpoints";
import { usePref } from "@/lib/prefs";

export type PanelMode = "column" | "overlay" | "drawer";
export type PanelSection = "about" | "agents";
export type ProjectPanel = {
  open: boolean;
  /** Where it is, or would open now. */
  mode: PanelMode;
  /** `from` is the control that was used: closing gives the focus back to the one that opened the panel. */
  toggle(from: HTMLElement | null): void;
  /** The focus goes to the panel's heading, or with `focusSection` to the section's own. */
  openAt(section: PanelSection, from: HTMLElement | null, opts?: { focusSection?: boolean }): void;
  /** Focuses the heading the panel was last opened at. */
  focusHeading(): void;
  close(): void;
  /** Where the focus goes when the panel closes with the focus in it. */
  returnFocus(): HTMLElement | null;
};

export const PROJECT_DETAILS_ID = "project-details";
/** Marks the header's control that opens the panel: its toggle, or ⋯ while the toggle is in there. */
export const OPENS_DETAILS = { "data-opens-details": "" };
/** A section's element in the panel, for `openAt`. */
export const sectionId = (section: PanelSection) => `${PROJECT_DETAILS_ID}-${section}`;

/** "open" while the column was last left open in this browser. */
const PROJECT_DETAILS_PREF = "bwn-project-details";
const parseOpenPref = (raw: string) => (raw === "open" || raw === "closed" ? raw : undefined);
const COLUMN_REM = 20;

export const projectDetailsPanel = () => document.getElementById(PROJECT_DETAILS_ID);

/**
 * Whether the Project details panel is open, and where (projects spec §6.1): a column while the files keep the room for
 * their two panes beside it, else an overlay, and a drawer below `md`. `area` holds the files and the panel, so opening
 * can't change the answer; it must be there from the first render on. An overlay or a drawer stays one until it closes,
 * and only the column remembers that it was open.
 */
export function useProjectPanel(area: RefObject<HTMLElement | null>): ProjectPanel {
  const mobile = useMedia(MOBILE);
  // False until it is measured, which is before the first paint.
  const [fits, setFits] = useState(false);
  useLayoutEffect(() => {
    if (!area.current) return;
    return watchWidth(area.current, (rem) => setFits(rem - COLUMN_REM >= DRILL_BELOW_REM));
  }, [area]);
  const byWidth: PanelMode = mobile ? "drawer" : fits ? "column" : "overlay";
  const [pref, setPref] = usePref<"open" | "closed">(PROJECT_DETAILS_PREF, "closed", parseOpenPref);
  // Null: not opened or closed on this visit.
  const [state, setState] = useState<{ open: boolean; kept: PanelMode | null } | null>(null);
  const open = state ? state.open : pref === "open" && byWidth === "column";
  // A column that was remembered counts as opened, and one that loses its room is an overlay from then on.
  if (open && (state === null || (state.kept === null && byWidth !== "column"))) {
    setState({ open: true, kept: byWidth === "column" ? null : byWidth });
  }
  const mode = (open && state?.kept) || byWidth;

  const latest = useRef({ open, mode });
  latest.current = { open, mode };
  const opener = useRef<HTMLElement | null>(null);
  /** The section whose heading takes the focus; null for the panel's. */
  const focused = useRef<PanelSection | null>(null);

  const returnFocus = useCallback(
    () =>
      opener.current?.isConnected
        ? opener.current
        : document.querySelector<HTMLElement>("[data-opens-details]"),
    [],
  );
  const focusHeading = useCallback(() => {
    const own = focused.current && document.getElementById(sectionId(focused.current));
    const heading = own ? own.querySelector("h3") : projectDetailsPanel()?.querySelector("h2");
    heading?.focus({ preventScroll: true });
  }, []);
  const openAt = useCallback(
    (
      section: PanelSection,
      from: HTMLElement | null,
      { focusSection = false }: { focusSection?: boolean } = {},
    ) => {
      focused.current = focusSection ? section : null;
      const now = latest.current;
      if (!now.open) {
        opener.current = from;
        flushSync(() => setState({ open: true, kept: now.mode === "column" ? null : now.mode }));
        if (now.mode === "column") setPref("open");
      }
      focusHeading();
      document.getElementById(sectionId(section))?.scrollIntoView({ block: "nearest" });
    },
    [setPref, focusHeading],
  );
  const close = useCallback(() => {
    const now = latest.current;
    if (!now.open) return;
    const inside = projectDetailsPanel()?.contains(document.activeElement) ?? false;
    flushSync(() => setState({ open: false, kept: null }));
    // An overlay and a drawer give the focus back themselves.
    if (now.mode !== "column") return;
    setPref("closed");
    if (inside) returnFocus()?.focus();
  }, [setPref, returnFocus]);
  const toggle = useCallback(
    (from: HTMLElement | null) => (latest.current.open ? close() : openAt("about", from)),
    [close, openAt],
  );
  return useMemo(
    () => ({ open, mode, toggle, openAt, focusHeading, close, returnFocus }),
    [open, mode, toggle, openAt, focusHeading, close, returnFocus],
  );
}
