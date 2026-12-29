import { CircleAlert, CircleCheck } from "lucide-react";
import {
  createContext,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { isMac, Kbd } from "@/components/ui/kbd";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { lastInputModality } from "@/lib/input-modality";
import { cn } from "@/lib/utils";

/** The bar's labels. "Save changes" lives here only: a page's save is this bar (ui-contract.test.ts). */
export const SAVE_BAR_COPY = {
  region: "Save",
  unsaved: "Unsaved changes",
  save: "Save changes",
  saving: "Saving…",
  discard: "Discard",
  reload: "Reload",
  tooltip: "Save",
} as const;

/**
 * What the bar says besides "Unsaved changes":
 * - `saved`: "✓ Saved." and what the save does now ("Restarting @dev when idle."), no buttons;
 * - `note`: a plain muted line, never a success ("Discarded · Undo", "Reloaded from disk · Undo"), no buttons;
 * - `error`: "⚠ Couldn't save. …" beside Discard and Save;
 * - `stale`: the files changed since they were read: the notice and Reload, no Save.
 * `saved` and `note` linger, then the bar leaves; `error` and `stale` stay until acted on.
 */
export type SaveBarOutcome =
  | { kind: "saved"; text: ReactNode; consequence?: ReactNode }
  | { kind: "note"; text: ReactNode; action?: ReactNode }
  | { kind: "error"; text: ReactNode; action?: ReactNode }
  | { kind: "stale"; text: ReactNode; onReload(): void };

/** How long a Saved line stays after the pointer and focus leave the bar. */
export const SAVED_LINGER_MS = 4000;
/** The exit's length (styles.css `.save-bar`): the bar stays mounted, hidden from assistive tech, until it ends. */
const EXIT_MS = 150;

/** Where pages' bars render: the shell's slot at the end of the content pane. Null renders a bar in place. */
const SlotContext = createContext<HTMLElement | null>(null);

/**
 * The shell's save-bar slot (DESIGN.md → Page forms): sticky at the bottom of the content pane, the full width right
 * of the sidebar, after the page's body. Empty, it takes no height. It is a container, so a page's bar can lay
 * itself out by the pane's width.
 */
export function SaveBarSlot({ children }: { children: ReactNode }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  return (
    <SlotContext value={slot}>
      {children}
      <div
        ref={setSlot}
        data-slot="save-bar-slot"
        className="@container/pane sticky bottom-0 z-20 mt-auto overflow-clip"
      />
    </SlotContext>
  );
}

/** Where the bar's row lines up: an ordinary page (the body's gutters), a Settings page (right of its sub-nav), or a
 *  pane that pins the bar to its own bottom (Files: flush with the pane's strips). */
export type SaveBarLayout = "page" | "settings" | "pane";

const OUTER: Record<SaveBarLayout, string> = {
  page: "",
  // The Settings grid (routes/_app/settings.tsx) has its 11.25rem sub-nav from 53.75rem of body, the pane less its
  // 1.5rem gutters: the bar starts at the sub-nav's right edge and its row at the content column, 2.5rem on.
  settings: "@min-[56.75rem]/pane:ml-[12.75rem]",
  pane: "",
};
const GUTTER: Record<SaveBarLayout, string> = {
  page: "px-4 md:px-6",
  settings: "px-4 md:px-6 @min-[56.75rem]/pane:pl-10!",
  pane: "",
};

/** Between a field and the bar, so the field's focus ring shows. */
const CLEAR_PX = 8;

/**
 * The page's bottom bar went from `was` to `now` pixels high: the focused field it now covers is scrolled above it. One
 * that was out of view stays there. One with no room above the bar isn't scrolled: from the next keystroke the line
 * being typed stays clear (a textarea by styles.css, a code editor by `scrollMarginBottom`), so the edit that brings the
 * bar up can land under it.
 */
function keepFocusClear(page: HTMLElement | null, was: number, now: number) {
  const at = document.activeElement;
  if (now <= was || !at || at === page || !page?.contains(at)) return;
  const { top, bottom, height } = at.getBoundingClientRect();
  const room = window.innerHeight - now - CLEAR_PX;
  if (bottom > room && top < window.innerHeight - was && height <= room)
    at.scrollIntoView({ block: "nearest" });
}

/** True while the pointer or focus is inside `el`, from its own events. */
function useInside() {
  const [pointer, setPointer] = useState(false);
  const [focus, setFocus] = useState(false);
  return {
    inside: pointer || focus,
    setFocus,
    /** A removed bar hears no pointerleave: it starts outside when it next shows. */
    reset: () => {
      setPointer(false);
      setFocus(false);
    },
    handlers: {
      onPointerEnter: () => setPointer(true),
      onPointerLeave: () => setPointer(false),
      onFocus: () => setFocus(true),
      onBlur: (e: React.FocusEvent<HTMLElement>) => {
        const to = e.relatedTarget as Node | null;
        if (!to || !e.currentTarget.contains(to)) setFocus(false);
      },
    },
  };
}

/**
 * The one save bar of a page with one save (DESIGN.md → Page forms). It shows only while there are unsaved changes or
 * an outcome: one row on the ground with a float-edge hairline, the status and its consequence on the left, Discard and
 * Save on the right. ⌘S / Ctrl+S saves while it is mounted. Under the shell's `SaveBarSlot` it renders there, outside
 * the page body; `layout="pane"` keeps it in place (the Files pane pins it to its own bottom).
 */
export function SaveBar({
  dirty,
  saving,
  consequence,
  outcome,
  outcomeKey,
  canSave,
  heldBy,
  onSave,
  onDiscard,
  returnFocus,
  width,
  layout = "page",
  active = true,
  saveId,
  onHeight,
  onLingered,
}: {
  /** The draft differs from what is saved. */
  dirty: boolean;
  saving: boolean;
  /** What saving does ("Restarts @dev when idle."), or why it can't ("Fix the errors to save."): muted, after the status. */
  consequence?: ReactNode;
  outcome?: SaveBarOutcome;
  /** Bumped by each outcome, so a repeated one is shown and announced again. */
  outcomeKey: number;
  /** False while the save is blocked (invalid, locked by a file edit): Save stays, held, described by the consequence. */
  canSave: boolean;
  /** The id of what says elsewhere on the page why Save is held, in place of the consequence. */
  heldBy?: string | undefined;
  onSave(): void;
  onDiscard(): void;
  /** The form column (tabIndex -1): focus goes there when the bar, or the control holding focus, leaves. */
  returnFocus: RefObject<HTMLElement | null>;
  /** The form's max width, so the row's text and buttons line up with it ("max-w-[44rem]"). */
  width?: string;
  /** `pane` renders the bar in place, at the bottom of its pane; the others in the shell's slot. */
  layout?: SaveBarLayout;
  /** False while the page part that owns this bar is hidden (an inactive tab): no bar, no ⌘S. */
  active?: boolean;
  /** Save's id, for a page that moves focus to it (after a Reload). */
  saveId?: string;
  /** Hears the shown bar's height, for an editor's bottom scroll margin; it must be stable. */
  onHeight?: (px: number) => void;
  /** Hears the key of a Saved or note once its line has left, its exit included, or once the bar is
   *  unmounted with it; it must be stable. */
  onLingered?: (outcomeKey: number) => void;
}) {
  const slot = useContext(SlotContext);
  const [dismissed, setDismissed] = useState<number | null>(null);
  const lingers = outcome?.kind === "saved" || outcome?.kind === "note";
  const quiet = lingers && !dirty && !saving;
  const shown =
    active && (dirty || saving || (outcome !== undefined && !(quiet && dismissed === outcomeKey)));
  const buttons = shown && (dirty || saving) && outcome?.kind !== "stale" && !quiet;

  const { inside, setFocus, reset, handlers } = useInside();
  // A quiet outcome lingers until the pointer and focus have been out of the bar for the linger time.
  useEffect(() => {
    if (!shown || !quiet || inside) return;
    const id = setTimeout(() => setDismissed(outcomeKey), SAVED_LINGER_MS);
    return () => clearTimeout(id);
  }, [shown, quiet, inside, outcomeKey]);

  // The exit: the bar stays mounted (inert, hidden from assistive tech) for its 150ms, unless the save or discard that
  // ended it came from the keyboard, which never animates (DESIGN.md → Motion).
  const instant = useRef(false);
  const [mounted, setMounted] = useState(shown);
  if (shown && !mounted) instant.current = false;
  // An inactive tab's bar goes at once: the shown tab's bar takes the slot in the same commit.
  if (shown !== mounted && (shown || instant.current || !active)) setMounted(shown);
  if (!mounted && inside) reset();
  const leaving = mounted && !shown;
  // A Saved or note that stays on screen leaves later by its timer, not by the key that saved: that exit animates.
  useEffect(() => {
    if (shown && quiet) instant.current = false;
  }, [shown, quiet]);
  useEffect(() => {
    if (!leaving) return;
    const id = setTimeout(() => setMounted(false), EXIT_MS);
    return () => clearTimeout(id);
  }, [leaving]);
  const lingered = quiet && dismissed === outcomeKey && !mounted;
  useEffect(() => {
    if (lingered) onLingered?.(outcomeKey);
  }, [lingered, outcomeKey, onLingered]);
  // A Saved or note whose whole bar is taken off the page has left too.
  const onPage = useRef<() => void>(undefined);
  onPage.current = quiet ? () => onLingered?.(outcomeKey) : undefined;
  useEffect(() => () => onPage.current?.(), []);

  // When the bar, or the button holding focus, goes, focus goes to the form column rather than the page's body.
  const barRef = useRef<HTMLElement | null>(null);
  const hadFocus = useRef(false);
  const hadButtons = useRef(buttons);
  useLayoutEffect(() => {
    const el = barRef.current;
    const now = document.activeElement;
    const inBar = !!el && !!now && el.contains(now);
    const dropped = !now || now === document.body || (inBar && leaving);
    // Only when the bar left or its buttons went: a click on the page's blank space keeps its own blur.
    const went = leaving || !el || (hadButtons.current && !buttons);
    hadButtons.current = buttons;
    if (hadFocus.current && dropped && went) {
      returnFocus.current?.focus({ preventScroll: true });
      setFocus(false);
    }
    hadFocus.current = inBar && !leaving;
  });

  const run = (f: () => void) => {
    instant.current = lastInputModality() === "keyboard";
    f();
  };
  const blocked = saving || !canSave;
  const trySave = () => {
    if (!blocked) run(onSave);
  };

  // ⌘S / Ctrl+S: while the page has a bar, the browser's Save page never opens. An editor that saved on the key
  // already (CodeMirror's Mod-s) prevented it; a dialog over the page keeps its own keys.
  const keySave = useRef(trySave);
  keySave.current = trySave;
  const showsSave = buttons;
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      const s = e.key.toLowerCase() === "s" || e.code === "KeyS";
      if (!s || !(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.isComposing) return;
      if (e.defaultPrevented) return;
      if (e.target instanceof Element && e.target.closest("[role=dialog],[role=alertdialog]"))
        return;
      e.preventDefault();
      if (showsSave) keySave.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, showsSave]);

  // The shown bar's height, and a little more, is the bottom scroll margin of the page's controls (styles.css), so one
  // scrolled into view or focused clears it. Only a bar in the shell's slot covers the page.
  const docked = slot !== null && layout !== "pane";
  const measure = useCallback(
    (el: HTMLElement | null) => {
      barRef.current = el;
      if (!el) return;
      const detach = () => {
        if (barRef.current === el) barRef.current = null;
      };
      const root = document.documentElement.style;
      let mine = "";
      let height = 0;
      const report = () => {
        const was = height;
        height = el.offsetHeight;
        mine = `${height + CLEAR_PX}px`;
        if (docked) root.setProperty("--page-footer-clearance", mine);
        onHeight?.(height);
        // The first change to a field brings the bar up, after the focus has scrolled.
        if (docked && !el.contains(document.activeElement))
          keepFocusClear(slot.parentElement, was, height);
      };
      report();
      const ro = new ResizeObserver(report);
      ro.observe(el);
      return () => {
        ro.disconnect();
        detach();
        // Another bar may have taken the slot already: only this bar's own value goes.
        if (docked && root.getPropertyValue("--page-footer-clearance") === mine)
          root.removeProperty("--page-footer-clearance");
        onHeight?.(0);
      };
    },
    [docked, slot, onHeight],
  );

  const noteId = useId();
  if (!mounted) return null;

  const errorLine = outcome?.kind === "error" || outcome?.kind === "stale";
  // The consequence says why a held Save is held: it describes Save while it is on screen.
  const describes = !canSave && consequence != null && !errorLine;
  const status = (
    <Status
      dirty={dirty || saving}
      consequence={consequence}
      outcome={outcome}
      noteId={noteId}
      quiet={quiet}
      outcomeKey={outcomeKey}
    />
  );
  const shortcut = isMac() ? "Meta+S" : "Control+S";
  const node = (
    <section
      ref={measure}
      aria-label={SAVE_BAR_COPY.region}
      aria-hidden={leaving || undefined}
      inert={leaving || undefined}
      data-slot="save-bar"
      data-state={leaving ? "closed" : "open"}
      className={cn("save-bar @container border-t border-float-edge bg-background", OUTER[layout])}
      {...handlers}
    >
      <div className={GUTTER[layout]}>
        <div
          className={cn(
            "flex min-h-14 flex-wrap items-center gap-x-4 gap-y-2 pt-2 pb-[max(0.5rem,var(--safe-bottom))] @max-[40rem]:grid @max-[40rem]:grid-cols-[minmax(0,1fr)]",
            width,
          )}
        >
          {status}
          {outcome?.kind === "stale" ? (
            <div className="ml-auto flex shrink-0 @max-[40rem]:ml-0">
              <Button
                type="button"
                className="h-10 min-w-32 @max-[40rem]:w-full"
                onClick={() => run(outcome.onReload)}
              >
                {SAVE_BAR_COPY.reload}
              </Button>
            </div>
          ) : buttons ? (
            // Below 40rem they share one row; when large text leaves no room for that, Save goes above Discard.
            <div className="ml-auto flex shrink-0 items-center gap-2 @max-[40rem]:ml-0 @max-[40rem]:flex-wrap-reverse">
              <Button
                type="button"
                variant="ghost"
                aria-disabled={saving || !dirty || undefined}
                className="h-10 min-w-32 @max-[40rem]:min-w-fit! @max-[40rem]:flex-1"
                onClick={() => {
                  if (!saving && dirty) run(onDiscard);
                }}
              >
                {SAVE_BAR_COPY.discard}
              </Button>
              <TooltipProvider>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      id={saveId}
                      type="button"
                      aria-disabled={blocked || undefined}
                      aria-busy={saving || undefined}
                      aria-describedby={heldBy ?? (describes ? noteId : undefined)}
                      aria-keyshortcuts={shortcut}
                      className="h-10 min-w-32 @max-[40rem]:min-w-fit! @max-[40rem]:flex-1"
                      onClick={trySave}
                    >
                      {/* Both labels share one cell, so Save keeps the wider one's width while saving. */}
                      <span className="grid justify-items-center *:col-start-1 *:row-start-1">
                        <span
                          aria-hidden={saving || undefined}
                          className={cn(saving && "invisible")}
                        >
                          {SAVE_BAR_COPY.save}
                        </span>
                        <span
                          aria-hidden={!saving || undefined}
                          className={cn("flex items-center gap-1.5", !saving && "invisible")}
                        >
                          <Spinner />
                          {SAVE_BAR_COPY.saving}
                        </span>
                      </span>
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>
                    {SAVE_BAR_COPY.tooltip}
                    <Kbd keys={["Mod", "S"]} />
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
            </div>
          ) : null}
        </div>
      </div>
    </section>
  );
  return docked ? createPortal(node, slot) : node;
}

/** The status line: 13/18, wrapping, growing the bar; no reserved empty line. */
function Status({
  dirty,
  consequence,
  outcome,
  noteId,
  quiet,
  outcomeKey,
}: {
  dirty: boolean;
  consequence?: ReactNode;
  outcome?: SaveBarOutcome;
  noteId: string;
  quiet: boolean;
  outcomeKey: number;
}) {
  const muted = "text-muted-foreground";
  let line: ReactNode = null;
  if (outcome?.kind === "error" || outcome?.kind === "stale") {
    line = (
      <span key={outcomeKey} className="flex items-start gap-1.5 text-destructive">
        <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {outcome.text}
          {outcome.kind === "error" && outcome.action ? <> {outcome.action}</> : null}
        </span>
      </span>
    );
  } else if (quiet && outcome?.kind === "saved") {
    line = (
      <span key={outcomeKey} className="flex items-start gap-1.5">
        <CircleCheck aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-success" />
        <span className="min-w-0">
          <span>{outcome.text}</span>
          {outcome.consequence != null ? (
            <span className={muted}> {outcome.consequence}</span>
          ) : null}
        </span>
      </span>
    );
  } else if (quiet && outcome?.kind === "note") {
    line = (
      <span key={outcomeKey} className={muted}>
        {outcome.text}
        {outcome.action ? <> · {outcome.action}</> : null}
      </span>
    );
  }
  const errorLine = outcome?.kind === "error" || outcome?.kind === "stale";
  return (
    <div className="min-w-0 flex-1 text-[0.8125rem] leading-[1.125rem]">
      {dirty && !errorLine ? (
        <p>
          {SAVE_BAR_COPY.unsaved}
          {consequence != null ? (
            <>
              <span aria-hidden="true" className={`${muted} @max-[40rem]:hidden`}>
                {" · "}
              </span>
              <span id={noteId} className={`${muted} @max-[40rem]:block`}>
                {consequence}
              </span>
            </>
          ) : null}
        </p>
      ) : null}
      <div role="alert">{errorLine ? line : null}</div>
      <div role="status">{errorLine ? null : line}</div>
    </div>
  );
}
