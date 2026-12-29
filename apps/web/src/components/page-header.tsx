import type { ReactNode, Ref } from "react";
import { useShell } from "@/components/shell-context";
import { COARSE_ICON_GROUP } from "@/components/ui/button";
import { SidebarTrigger, useSidebar } from "@/components/ui/sidebar";
import { useEmbedded } from "@/lib/embedded";
import { useDocumentTitle } from "@/lib/use-document-title";
import { cn } from "@/lib/utils";

/** The one header every signed-in screen renders: sidebar trigger, the page h1, an actions slot. */
export function PageHeader({
  title,
  heading,
  leading,
  titleClassName,
  documentTitle,
  meta,
  actions,
  titleFromData = false,
  wrap = false,
  wrapActions = false,
  headerRef,
}: {
  title: string;
  /** The h1's content when it needs more than the plain title (a spawned agent's kept " · ab12"). */
  heading?: ReactNode;
  /** Before the h1, outside it (the session's avatar). */
  leading?: ReactNode;
  /** Extra h1 classes (the session caps its name at 45% of the header). */
  titleClassName?: string;
  documentTitle?: string;
  meta?: ReactNode;
  actions?: ReactNode;
  /** The title is data (an agent or task name): it truncates down to a 4rem floor. A static title never shrinks. */
  titleFromData?: boolean;
  /** The header may take a second line: an item that can't fit (a view switch at 200% text on a phone) moves
   *  under the title with an `@max-` container variant (order-last, basis-full) instead of painting over its neighbours.
   *  "large-text" takes it only under 16rem (large text on a phone): wider, the header stays one line and a data title
   *  truncates beside the actions. */
  wrap?: boolean | "large-text";
  /** The actions may wrap onto their own line and break between themselves, so labelled actions beside a wide sidebar
   *  (200% text at tablet widths) never push the page sideways. Only meaningful with `wrap`, and applies where it does. */
  wrapActions?: boolean;
  /** The `<header>` element, for a popover that anchors to the whole header. */
  headerRef?: Ref<HTMLElement>;
}) {
  const shell = useShell();
  useDocumentTitle(documentTitle ?? title);
  return (
    <>
      <header
        ref={headerRef}
        className={cn(
          // The plate runs under the status bar in standalone (black-translucent): its height grows by the top inset,
          // so the 3rem row keeps its size below it. Border-box, so the inset is added to the height, not taken from it.
          "@container flex shrink-0 items-center gap-2 border-b px-4 md:px-6",
          // One line of 40px touch controls, the padding and the rule make the same 3rem as an unwrapped header.
          wrap === true
            ? "min-h-[calc(3rem_+_var(--safe-top))] flex-wrap gap-y-1 pt-[calc(0.25rem_+_var(--safe-top))] pb-[calc(0.25rem_-_1px)]"
            : "h-[calc(3rem_+_var(--safe-top))] pt-[var(--safe-top)]",
          wrap === "large-text" &&
            "max-[16rem]:h-auto max-[16rem]:min-h-[calc(3rem_+_var(--safe-top))] max-[16rem]:flex-wrap max-[16rem]:gap-y-1 max-[16rem]:pt-[calc(0.25rem_+_var(--safe-top))] max-[16rem]:pb-[calc(0.25rem_-_1px)]",
        )}
      >
        <NavTrigger />
        {leading}
        <h1
          // A name reads in its own direction, so one that is cut keeps its start.
          dir="auto"
          className={cn(
            "font-heading text-base leading-5 font-semibold tracking-[-0.01em]",
            // Give-way order: the meta name (it never takes room from the title), then a data title (to a
            // floor), then nothing else shrinks.
            // Below a 22rem header the floor drops to 1.5rem: at 320px a long name, the Hibernated badge and
            // three icon actions don't fit beside a 4rem floor, and the actions would leave the screen.
            titleFromData
              ? "min-w-16 truncate @max-[22rem]:min-w-6"
              : heading !== undefined
                ? "min-w-0 truncate"
                : "shrink-0",
            titleClassName,
          )}
          // Anything that truncates keeps its full value in title; a static title never truncates.
          title={titleFromData || heading !== undefined ? title : undefined}
        >
          {heading ?? title}
        </h1>
        {/* No box of its own: the badge and name are the header's items, so a truncating title can't
            squeeze a wrapper to 0px under a shrink-0 badge (the actions would paint over it). */}
        {meta && <div className="contents">{meta}</div>}
        {/* On coarse pointers neighbouring icon actions are 40px boxes 4px apart, not overlapping expanders
            (U4 §11.3). */}
        {actions && (
          <div
            className={cn(
              "ml-auto flex items-center gap-2",
              !wrapActions
                ? "shrink-0"
                : wrap === "large-text"
                  ? "shrink-0 max-[16rem]:min-w-0 max-[16rem]:shrink max-[16rem]:flex-wrap max-[16rem]:justify-end"
                  : "min-w-0 flex-wrap justify-end",
              COARSE_ICON_GROUP,
            )}
          >
            {actions}
          </div>
        )}
      </header>
      {shell && <ReconnectStrip lost={shell.connectionLost} />}
    </>
  );
}

/**
 * A mono name inside `meta`: the first thing to give way, strictly. A zero basis that grows up to its own width
 * means it only takes the room the title and badge leave, so it truncates to nothing before the title shrinks.
 * It hides on a narrow header.
 */
export function HeaderName({ value }: { value: string }) {
  return (
    <span
      data-slot="header-name"
      title={value}
      className="min-w-0 max-w-max grow basis-0 truncate font-mono text-muted-foreground @max-[32rem]:hidden"
    >
      {value}
    </span>
  );
}

/** The live region is always mounted (empty when connected) so screen readers announce the change. */
function ReconnectStrip({ lost }: { lost: boolean }) {
  return (
    <div role="status" aria-live="polite" className="shrink-0">
      {lost && (
        <div className="flex h-8 items-center gap-2 bg-muted px-4 text-[0.8125rem] text-muted-foreground md:px-6">
          <span aria-hidden="true" className="size-1.5 rounded-full bg-warning" />
          Connection lost. Reconnecting…
        </div>
      )}
    </div>
  );
}

/** Screen body below the PageHeader. */
export function PageBody({ children }: { children: ReactNode }) {
  return <div className="px-4 py-6 md:px-6">{children}</div>;
}

/**
 * The button that opens the navigation. Embedded, a 6px dot and a longer name tell that other workspaces have
 * unread, since the shell's own switcher is out of sight on a phone.
 */
function NavTrigger() {
  const shell = useEmbedded();
  const { isMobile } = useSidebar();
  // Only on a phone: on a desktop the shell's own rail shows the unread.
  const others = shell !== null && isMobile && shell.othersUnread > 0;
  if (!others) return <SidebarTrigger className="-ml-1.5" />;
  return (
    <span className="relative -ml-1.5 inline-flex">
      <SidebarTrigger aria-label="Open navigation, other workspaces have unread" />
      <span
        aria-hidden="true"
        className="pointer-events-none absolute top-1 right-1 size-1.5 rounded-full bg-foreground ring-2 ring-background"
      />
    </span>
  );
}
