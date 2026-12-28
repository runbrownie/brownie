import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { useEffect } from "react";
import { isMac } from "@/components/ui/kbd";
import { chiefOfStaffOf, goToChief } from "@/features/chief-of-staff/chief";
import { isLibraryList } from "@/features/library/last-tab";
import { newTask } from "@/features/tasks/actions";
import { useEmbedded, useEmbeddedSend } from "@/lib/embedded";
import { useShortcut } from "@/lib/shortcuts";
import { setShortcutsSheetOpen, toggleShortcutsSheet } from "./sheet-store";
import { SHORTCUTS_SHEET_ID, ShortcutsSheet } from "./shortcuts-sheet";

/** Below 768 the sheet is a modal drawer, and `?` still closes it; behind any other modal it stays blocked. */
const ownsSheet = (modal: Element) => modal.id === SHORTCUTS_SHEET_ID;

/** The physical digit row, whatever the layout types there (AZERTY's Ctrl+1 is "&"). */
const WORKSPACE_KEY = /^Digit([1-9])$/;

/**
 * Embedded in the Brownie app that owns the shortcuts, Cmd/Ctrl+1-9 switches workspace: the key goes to the shell
 * (which would otherwise lose it to the frame) and the browser's own tab switch is stopped. Nothing else is
 * forwarded, never Cmd+K.
 */
function useWorkspaceKeys() {
  const owns = useEmbedded()?.shortcuts === true;
  const send = useEmbeddedSend();
  useEffect(() => {
    if (!owns || !send) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat || e.isComposing || e.altKey || e.shiftKey) return;
      // The platform's own modifier only: Cmd on Apple platforms, Ctrl elsewhere (Ctrl+2 on a Mac is not a switch).
      if (isMac() ? !e.metaKey || e.ctrlKey : !e.ctrlKey || e.metaKey) return;
      const digit = WORKSPACE_KEY.exec(e.code)?.[1];
      if (!digit) return;
      e.preventDefault();
      send({ type: "key", key: digit as "1" });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [owns, send]);
}

/** Registers the app-wide single-key bindings (§10.3) and hosts the sheet that lists them. Matching
 *  is on `event.key`, so `?` works on layouts where it needs Shift. */
export function GlobalShortcuts() {
  const navigate = useNavigate();
  const router = useRouter();
  const qc = useQueryClient();
  useWorkspaceKeys();
  useShortcut("g i", () => void navigate({ to: "/inbox" }));
  useShortcut("g t", () => void navigate({ to: "/tasks" }));
  useShortcut("g f", () => void navigate({ to: "/projects" }));
  useShortcut(
    "g l",
    () =>
      void navigate({
        to: "/library",
        replace: isLibraryList(router.state.location.pathname),
      }),
  );
  useShortcut("g p", () => void navigate({ to: "/profiles" }));
  useShortcut("g x", () => void navigate({ to: "/kits" }));
  useShortcut("g k", () => void navigate({ to: "/skills" }));
  useShortcut("g s", () => void navigate({ to: "/schedules" }));
  useShortcut("g u", () => void navigate({ to: "/usage" }));
  useShortcut("g a", () => void navigate({ to: "/agents" }));
  // Its chat, or onboarding's step 2 while there is none.
  useShortcut("g c", () => void goToChief(navigate, chiefOfStaffOf(qc)));
  useShortcut("c", () => newTask(router));
  useShortcut("?", toggleShortcutsSheet, { allowInModal: ownsSheet });
  // Leaving the shell (sign-out) closes it, so the next shell doesn't open with it.
  useEffect(() => () => setShortcutsSheetOpen(false), []);
  return <ShortcutsSheet />;
}
