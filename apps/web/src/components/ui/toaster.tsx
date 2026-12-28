import { ApiError } from "@brownie/shared";
import { X } from "lucide-react";
import type { CSSProperties } from "react";
import { Toaster as Sonner, toast } from "sonner";
import { useIsMobile } from "@/hooks/use-mobile";
import { MODAL_SELECTOR } from "@/lib/shortcuts";

export type Notification = {
  /** A stable id: a later notification with the same id updates that toast in place, never stacks a second one. */
  id?: string;
  text: string;
  action?: { label: string; run(): void };
  undo?: () => Promise<void>;
  /** How long it stays, when it must match a window the server enforces (an Undo window); otherwise by text length.
   *  `Infinity`: until it is closed or its action runs; it has a Close button. */
  durationMs?: number;
};

/** Sonner's container label (it appends the hotkey hint, so select by prefix); the release check and the tests select by it, never by Sonner's default. */
export const TOASTER_LABEL = "Toast notifications";
/** Whether it is in a toast. A toast goes, and the focus with it. */
export const inToaster = (el: Element | null) =>
  !!el?.closest(`section[aria-label^="${TOASTER_LABEL}"]`);

const MIN_MS = 5000;
const PER_CHAR_MS = 60;
/** Touch has no hover-pause, so a longer text stays longer. */
export const toastDuration = (text: string) => Math.max(MIN_MS, text.length * PER_CHAR_MS);

// rem, so toasts follow the text size like the rest of the UI (WCAG 1.4.4).
const BUTTON =
  "ml-auto inline-flex h-7 shrink-0 items-center rounded-md px-2 text-[0.8125rem] font-medium text-foreground transition-colors duration-150 hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50";
// min-h is a one-line toast with an action (the h-7 button, the padding and the border), so a toast without one is as tall.
const CLASS_NAMES = {
  toast:
    "flex min-h-[2.875rem] w-full items-center gap-2 rounded-md border border-float-edge bg-popover px-3 py-2 text-[0.8125rem] leading-[1.125rem] text-popover-foreground",
  content: "min-w-0 flex-1",
  title: "text-[0.8125rem] leading-[1.125rem] [overflow-wrap:anywhere]",
  actionButton: BUTTON,
  // Sonner puts it first; it reads last, after the action.
  closeButton:
    "order-last inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring pointer-coarse:size-10",
};
const TOAST_OPTIONS = {
  unstyled: true,
  classNames: CLASS_NAMES,
  closeButtonAriaLabel: "Close",
};
/** A toast that stays has two buttons: they go under its text when large text leaves no room beside it. */
const STAYS = {
  toast: "flex-wrap gap-x-1!",
  content: "min-w-[min(10rem,100%)]!",
  actionButton: "ml-0!",
  closeButton: "ml-auto",
};
const ICONS = { close: <X aria-hidden="true" className="size-4" /> };
/** Sonner sets the system's font on its list. */
const PHONE_STYLE: CSSProperties = { fontFamily: "var(--font-sans)" };
const DESKTOP_OFFSET = {
  bottom: "calc(16px + var(--composer-h, 0px))",
  left: "calc(var(--sidebar-current-width) + 16px)",
};
/** Sonner's 356px, but never past the content column: 16px gutters each side of the area right of the sidebar, less
 *  what sits right of a docked composer (Agent details beside the session). Phones: Sonner's own full-width rule. */
const DESKTOP_STYLE = {
  ...PHONE_STYLE,
  "--width":
    "min(356px, calc(100vw - var(--sidebar-current-width, 0px) - 32px - var(--composer-inset-right, 0px)))",
} as CSSProperties;
const PHONE_OFFSET = {
  bottom: "calc(16px + var(--composer-h, 0px) + var(--safe-bottom))",
};

/** One <Toaster /> in the _app layout; nothing else imports sonner. */
export function Toaster() {
  const mobile = useIsMobile();
  return (
    <Sonner
      position={mobile ? "bottom-center" : "bottom-left"}
      offset={mobile ? PHONE_OFFSET : DESKTOP_OFFSET}
      mobileOffset={mobile ? PHONE_OFFSET : DESKTOP_OFFSET}
      containerAriaLabel={TOASTER_LABEL}
      visibleToasts={3}
      gap={8}
      expand
      style={mobile ? PHONE_STYLE : DESKTOP_STYLE}
      toastOptions={TOAST_OPTIONS}
      icons={ICONS}
    />
  );
}

const held: Notification[] = [];
let observer: MutationObserver | undefined;

function modalOpen() {
  return document.querySelector(MODAL_SELECTOR) !== null;
}

/** Radix's hideOthers marks the toaster's subtree aria-hidden while a modal is open and clears it a
 *  moment after the modal's state flips to closed; a toast shown before then would not be announced. */
function hidden() {
  return document.querySelector(`section[aria-label^="${TOASTER_LABEL}"]`)?.closest('[aria-hidden="true"]') != null;
}

function release() {
  if (modalOpen() || hidden()) return;
  observer?.disconnect();
  observer = undefined;
  for (const n of held.splice(0)) show(n);
}

function hold(n: Notification) {
  // A held toast with the same id is replaced: only its latest text shows on release.
  const same = n.id === undefined ? -1 : held.findIndex((h) => h.id === n.id);
  if (same >= 0) held.splice(same, 1);
  held.push(n);
  if (observer) return;
  observer = new MutationObserver(release);
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["data-state", "aria-modal", "aria-hidden"],
  });
}

function show({ id, text, action, undo, durationMs }: Notification) {
  let undone = false;
  const label = undo ? "Undo" : action?.label;
  const stays = durationMs === Number.POSITIVE_INFINITY;
  toast(text, {
    ...(id !== undefined ? { id } : {}),
    duration: durationMs ?? toastDuration(text),
    closeButton: stays,
    classNames: stays ? STAYS : {},
    action:
      label === undefined
        ? undefined
        : {
            label,
            onClick: (e) => {
              if (!undo) return action?.run();
              if (undone) return e.preventDefault();
              undone = true;
              (e.currentTarget as HTMLButtonElement).disabled = true;
              Promise.resolve()
                .then(undo)
                .catch((err: unknown) =>
                notify({
                  text:
                    err instanceof ApiError ? err.message : "Couldn't undo: can't reach the server.",
                }),
              );
            },
          },
  });
}

/** Shows a toast. While a modal layer is open it is held (the modal marks the toaster aria-hidden, so
 *  it would not be announced) and shown when the last one closes. */
export function notify(n: Notification): void {
  if (held.length > 0 || modalOpen()) hold(n);
  else show(n);
}

/** Takes back the toast with this id, held or shown. */
export function dismissToast(id: string): void {
  toast.dismiss(id);
  const at = held.findIndex((h) => h.id === id);
  if (at >= 0) held.splice(at, 1);
}

/** Sign-out: drop every toast, held or shown (they belong to the previous user), and stop watching for the modal to close. */
export function resetToasts() {
  toast.dismiss();
  held.length = 0;
  observer?.disconnect();
  observer = undefined;
}
