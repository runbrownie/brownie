import { Check, ChevronDown, X } from "lucide-react";
import {
  type CSSProperties,
  type FocusEvent,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";
import { Button } from "@/components/ui/button";
import {
  Drawer,
  DrawerBody,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
} from "@/components/ui/drawer";
import { Kbd } from "@/components/ui/kbd";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Isolated, visibleControls } from "@/components/untrusted-text";
import { useIsMobile } from "@/hooks/use-mobile";
import { cn } from "@/lib/utils";
import { hostOf } from "./page-url";
import { isEmptySlot, useFrozenList } from "./use-frozen-list";
import { agentName, useViewport, type ViewportTab } from "./viewport-context";

/**
 * The tab row (browser spec §8.4, design B7, B8): not a `tablist`, which can't hold a close button and
 * hides the active state when disabled. Viewers get a list of text; the driver a tab button and a close
 * button per item. On a phone there is no row: the address row ends with the tab count (`PhoneTabs`).
 */

const driving = (s: { you: string; phase: string }) => s.you === "driver" && s.phase === "driving";

/** What a tab is called, as text: its title (controls shown as tokens), else its host, else "New tab". */
function tabName(t: ViewportTab): string {
  return visibleControls(t.title).trim() || hostOf(t.url) || "New tab";
}

/** The tab's words: the title bidi-isolated and cut at the end; the host when it has none; "New tab",
 *  muted, when it has neither (`about:blank`, design N10). */
function TabLabel({ tab }: { tab: ViewportTab }) {
  const title = visibleControls(tab.title).trim();
  const host = hostOf(tab.url);
  return (
    <span dir="auto" className="min-w-0 flex-1 truncate">
      {title ? (
        <Isolated>{title}</Isolated>
      ) : host ? (
        host
      ) : (
        <span className="text-muted-foreground">New tab</span>
      )}
    </span>
  );
}

/** The tooltip, in lines: the title (bidi-isolated, wrapping), the host on its own line, muted; with
 *  `closeHint` (the tab has keyboard focus) a third: the Del key and what it does. */
function TabTip({ tab, closeHint }: { tab: ViewportTab; closeHint?: ReactNode }) {
  const title = visibleControls(tab.title).trim();
  const host = hostOf(tab.url);
  return (
    <div className="flex flex-col items-start gap-0.5">
      {title && (
        <span dir="auto" className="break-words">
          <Isolated>{title}</Isolated>
        </span>
      )}
      {host && <span className="break-all text-muted-foreground">{host}</span>}
      {closeHint}
    </div>
  );
}

/** The keyboard hint under a focused tab's tooltip; none on coarse pointers, where its key isn't shown. */
function CloseHint() {
  return (
    <span className="flex items-center gap-1.5 text-muted-foreground pointer-coarse:hidden">
      <Kbd keys={["Del"]} />
      closes the tab
    </span>
  );
}

/** `:focus-visible` on an element (false where the selector isn't understood). */
function focusVisible(el: HTMLElement): boolean {
  try {
    return el.matches(":focus-visible");
  } catch {
    return false;
  }
}

/** Each slot's width in px, by tab id, measured as the row freezes. */
type Widths = ReadonlyMap<string, number>;

/**
 * The live list rule (design B8, browser spec §8.4): while the pointer or focus is in the row, the tabs
 * keep their places (`useFrozenList`) and their widths: each slot's width is measured as the row freezes
 * and pinned (`flex: 0 0 <px>`), so a tab added at the end of a full row never shrinks the others and
 * moves a × under the pointer. The new order and widths apply once both have left. `clearFocus` drops a
 * focus that left without a blur (the focused button was removed: Firefox and Safari fire none).
 */
function useRowFreeze<E extends HTMLElement>(
  listRef: RefObject<E | null>,
  onFocusLeave?: () => void,
) {
  const [pointer, setPointer] = useState(false);
  const [focus, setFocus] = useState(false);
  const [widths, setWidths] = useState<Widths | null>(null);
  const frozen = pointer || focus;
  if (!frozen && widths) setWidths(null);
  /** Pins the slots' widths when the row is about to freeze (not while it already is). */
  const pin = () => {
    if (frozen) return;
    const measured = new Map<string, number>();
    for (const li of listRef.current?.querySelectorAll<HTMLElement>("[data-slot-id]") ?? [])
      measured.set(li.dataset.slotId ?? "", li.getBoundingClientRect().width);
    setWidths(measured);
  };
  return {
    frozen,
    focus,
    clearFocus: () => setFocus(false),
    /** The style that pins a slot's width while the row is frozen (none for a slot that joined since). */
    slotStyle: (id: string): CSSProperties | undefined => {
      const w = widths?.get(id);
      return w ? { flex: `0 0 ${w}px` } : undefined;
    },
    handlers: {
      onPointerEnter: () => {
        pin();
        setPointer(true);
      },
      onPointerLeave: () => setPointer(false),
      onFocus: () => {
        pin();
        setFocus(true);
      },
      onBlur: (e: FocusEvent<HTMLElement>) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        setFocus(false);
        onFocusLeave?.();
      },
    },
  };
}

/** The active tab scrolls into view at once when it changes; nothing about tabs animates. */
function useActiveInView(active: string | null | undefined) {
  const ref = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (!active) return;
    ref.current
      ?.querySelector('[aria-current="true"]')
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [active]);
  return ref;
}

type RowHandlers = ReturnType<typeof useRowFreeze>["handlers"];

/** The row's 32px box, its `rule` under it, scrolling sideways when the tabs don't fit at their minimum. */
function TabRowList({
  label,
  listRef,
  className,
  children,
  ...handlers
}: {
  label: string;
  listRef: Ref<HTMLUListElement>;
  className?: string;
  children: ReactNode;
} & RowHandlers) {
  return (
    <ul
      ref={listRef}
      aria-label={label}
      className={cn(
        "flex h-[2.0625rem] shrink-0 items-center gap-1 overflow-x-auto overflow-y-hidden border-b border-border px-1 text-[0.8125rem] [scrollbar-width:none]",
        className,
      )}
      {...handlers}
    >
      {children}
    </ul>
  );
}

/** A tab's place: `flex: 1 1 200px`, 96px to 240px. An empty slot (a tab closed while frozen) keeps it. */
const SLOT = "flex h-7 min-w-24 max-w-60 flex-[1_1_200px] items-center";

/** A closed tab's place while the row is frozen: empty, its width kept. */
function EmptyTab({ id, style }: { id: string; style: CSSProperties | undefined }) {
  return <li data-slot-id={id} aria-hidden="true" style={style} className={SLOT} />;
}

/** "+N more": the pages past the 50 the row lists, muted text, never a button (design N11). */
function More({ count }: { count: number | undefined }) {
  if (!count) return null;
  return <li className="shrink-0 px-2 text-muted-foreground">{`+${count} more`}</li>;
}

/** Viewers: each tab is text; the active one is current, with the selected fill as its marker. */
export function ViewerTabs() {
  const { state, meta } = useViewport();
  const active = state.tabs?.active;
  const listRef = useActiveInView(active);
  const { frozen, handlers, slotStyle } = useRowFreeze(listRef);
  const slots = useFrozenList(state.tabs?.tabs ?? [], frozen);
  return (
    <TabRowList label={`${agentName(meta.agent)}'s tabs`} listRef={listRef} {...handlers}>
      {slots.map((t) =>
        isEmptySlot(t) ? (
          <EmptyTab key={t.id} id={t.id} style={slotStyle(t.id)} />
        ) : (
          <Tooltip key={t.id}>
            <TooltipTrigger asChild>
              <li
                data-slot-id={t.id}
                style={slotStyle(t.id)}
                aria-current={t.id === active ? "true" : undefined}
                className={cn(
                  SLOT,
                  "rounded-md px-2",
                  t.id === active && "bg-selected font-medium",
                )}
              >
                <TabLabel tab={t} />
              </li>
            </TooltipTrigger>
            <TooltipContent className="max-w-sm">
              <TabTip tab={t} />
            </TooltipContent>
          </Tooltip>
        ),
      )}
      <More count={state.tabs?.more} />
    </TabRowList>
  );
}

/**
 * The driver: each tab is a button (Enter or a click brings it to the front) beside its close button
 * (out of the tab order; the Delete key does the same from the tab). The tab buttons are one Tab stop
 * (a roving tabindex: ←/→, Home and End move). The only tab has no close button: absent, not disabled;
 * the server's refusal stays the guard. No "+" (P4).
 */
export function DriverTabs() {
  const { state, actions, meta } = useViewport();
  const tabs = state.tabs?.tabs ?? [];
  const active = state.tabs?.active ?? null;
  const listRef = useActiveInView(active);
  const [focusId, setFocusId] = useState<string | null>(null);
  /** Whether the focus on `focusId` came from the keyboard (:focus-visible), which adds the Del hint. */
  const [keyFocus, setKeyFocus] = useState(false);
  const row = useRowFreeze(listRef, () => setFocusId(null));
  const { frozen, handlers, slotStyle } = row;
  const slots = useFrozenList(tabs, frozen);
  const ids = slots.filter((t) => !isEmptySlot(t)).map((t) => t.id);
  const stop =
    focusId && ids.includes(focusId) ? focusId : active && ids.includes(active) ? active : ids[0];
  const only = tabs.length === 1 && !state.tabs?.more;
  const button = (id: string) =>
    listRef.current?.querySelector<HTMLButtonElement>(`[data-tab-id="${CSS.escape(id)}"]`);
  // The focused tab closed (its slot emptied or gone): focus stays in the row, on its neighbour. With no
  // neighbour to take it, the row's focus flag goes too: the removed button fired no blur on Firefox or
  // Safari, and a flag left on would keep the row frozen (old tabs as ghost slots) for good.
  const lastIds = useRef(ids);
  useEffect(() => {
    const before = lastIds.current;
    lastIds.current = ids;
    if (focusId && !ids.includes(focusId) && before.includes(focusId)) {
      const lost = !document.activeElement || document.activeElement === document.body;
      const at = before.indexOf(focusId);
      const next =
        before.slice(at + 1).find((id) => ids.includes(id)) ??
        before
          .slice(0, at)
          .reverse()
          .find((id) => ids.includes(id));
      if (lost && next) button(next)?.focus();
    }
    if (row.focus && !listRef.current?.contains(document.activeElement)) {
      row.clearFocus();
      setFocusId(null);
    }
  });
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>, id: string) => {
    const at = ids.indexOf(id);
    const to =
      e.key === "ArrowRight"
        ? ids[Math.min(at + 1, ids.length - 1)]
        : e.key === "ArrowLeft"
          ? ids[Math.max(at - 1, 0)]
          : e.key === "Home"
            ? ids[0]
            : e.key === "End"
              ? ids.at(-1)
              : undefined;
    if (to) {
      e.preventDefault();
      button(to)?.focus();
    } else if (e.key === "Delete") {
      e.preventDefault();
      if (!only) actions.closeTab(id);
    }
  };
  return (
    <TabRowList label={`${agentName(meta.agent)}'s tabs`} listRef={listRef} {...handlers}>
      {slots.map((t) => {
        if (isEmptySlot(t)) return <EmptyTab key={t.id} id={t.id} style={slotStyle(t.id)} />;
        const current = t.id === active;
        return (
          <li
            key={t.id}
            data-slot-id={t.id}
            style={slotStyle(t.id)}
            className={cn(
              SLOT,
              "group/tab rounded-md hover:bg-muted",
              current && "bg-selected font-medium hover:bg-selected",
            )}
          >
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  data-tab-id={t.id}
                  tabIndex={t.id === stop ? 0 : -1}
                  aria-current={current ? "true" : undefined}
                  aria-keyshortcuts="Delete"
                  onFocus={(e) => {
                    setFocusId(t.id);
                    setKeyFocus(focusVisible(e.currentTarget));
                  }}
                  onBlur={() => setKeyFocus(false)}
                  onKeyDown={(e) => onKeyDown(e, t.id)}
                  onClick={() => actions.activateTab(t.id)}
                  className="flex h-full min-w-0 flex-1 items-center rounded-md px-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <TabLabel tab={t} />
                </button>
              </TooltipTrigger>
              <TooltipContent className="max-w-sm">
                <TabTip
                  tab={t}
                  closeHint={keyFocus && focusId === t.id && !only && <CloseHint />}
                />
              </TooltipContent>
            </Tooltip>
            {!only && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    tabIndex={-1}
                    aria-label={`Close tab: ${tabName(t)}`}
                    onClick={() => actions.closeTab(t.id)}
                    className="mr-0.5 shrink-0"
                  >
                    <X aria-hidden="true" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  Close tab
                  <Kbd keys={["Del"]} />
                </TooltipContent>
              </Tooltip>
            )}
          </li>
        );
      })}
      <More count={state.tabs?.more} />
    </TabRowList>
  );
}

/**
 * The phone's tab count at the end of the address row, hidden with one tab. A viewer's is text; the
 * driver's a 40px ghost button with a chevron, opening the "Tabs" drawer: 44px rows (the title over its muted host, the
 * active one with a check and `aria-current`), each with a 40px × except the only tab, then "+N more"
 * (the count includes them). A row press brings its tab to the front and closes the drawer; × closes the
 * tab and keeps the drawer open. The list is frozen as the tab row is (design B8).
 */
export function PhoneTabs() {
  const { state } = useViewport();
  const [open, setOpen] = useState(false);
  const total = (state.tabs?.tabs.length ?? 0) + (state.tabs?.more ?? 0);
  const canDrive = driving(state);
  if (open && !canDrive) setOpen(false);
  const label = `${total} ${total === 1 ? "tab" : "tabs"}`;
  if (!canDrive)
    return total < 2 ? null : <span className="shrink-0 px-2 text-muted-foreground">{label}</span>;
  return (
    <>
      {total >= 2 && (
        <Button
          variant="ghost"
          aria-label={label}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpen(true)}
          className="h-10 shrink-0 font-normal"
        >
          {total}
          <ChevronDown aria-hidden="true" className="size-4" />
        </Button>
      )}
      <Drawer open={open} onOpenChange={setOpen}>
        <DrawerContent aria-describedby={undefined}>
          <DrawerHeader>
            <DrawerTitle>Tabs</DrawerTitle>
          </DrawerHeader>
          <DrawerBody className="p-2">
            <DrawerTabList onPicked={() => setOpen(false)} />
          </DrawerBody>
        </DrawerContent>
      </Drawer>
    </>
  );
}

/** The drawer's rows, frozen as the tab row is while the pointer or focus is in them (its own component,
 *  so the freeze goes with the drawer when it closes). */
function DrawerTabList({ onPicked }: { onPicked(): void }) {
  const { state, actions } = useViewport();
  const tabs = state.tabs?.tabs ?? [];
  const listRef = useRef<HTMLUListElement>(null);
  const row = useRowFreeze(listRef);
  const slots = useFrozenList(tabs, row.frozen);
  // A × that closed its own row took the focus with it, with no blur: the freeze mustn't stick.
  useEffect(() => {
    if (row.focus && !listRef.current?.contains(document.activeElement)) row.clearFocus();
  });
  // The drawer stays open when a close leaves one tab: only its × goes.
  const only = tabs.length + (state.tabs?.more ?? 0) === 1;
  return (
    <ul ref={listRef} className="grid" {...row.handlers}>
      {slots.map((t) => {
        if (isEmptySlot(t)) return <li key={t.id} aria-hidden="true" className="min-h-11" />;
        const current = t.id === state.tabs?.active;
        const host = hostOf(t.url);
        return (
          <li key={t.id} className="flex min-h-11 min-w-0 items-center gap-1">
            <button
              type="button"
              aria-current={current ? "true" : undefined}
              onClick={() => {
                actions.activateTab(t.id);
                onPicked();
              }}
              className={cn(
                "flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left",
                current && "bg-selected",
              )}
            >
              <span className="flex size-4 shrink-0 items-center justify-center">
                {current && <Check aria-hidden="true" className="size-4" />}
              </span>
              <span className="flex min-w-0 flex-1 flex-col">
                <TabLabel tab={t} />
                {host && (
                  <span className="truncate font-mono text-xs text-muted-foreground">{host}</span>
                )}
              </span>
            </button>
            {!only && (
              <Button
                variant="ghost"
                size="icon"
                aria-label={`Close tab: ${tabName(t)}`}
                onClick={() => actions.closeTab(t.id)}
                className="size-10 shrink-0"
              >
                <X aria-hidden="true" />
              </Button>
            )}
          </li>
        );
      })}
      {state.tabs?.more ? (
        <li className="flex min-h-11 items-center px-2 text-muted-foreground">
          {`+${state.tabs.more} more`}
        </li>
      ) : null}
    </ul>
  );
}

/** The tab row: none on a phone (the address row carries the count), the driver's buttons while this
 *  window drives, else the viewers' list. */
export function Tabs() {
  const { state } = useViewport();
  const mobile = useIsMobile();
  if (mobile) return null;
  return driving(state) ? <DriverTabs /> : <ViewerTabs />;
}
