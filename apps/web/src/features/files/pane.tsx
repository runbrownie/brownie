import type { ReactNode, Ref } from "react";

/** The pane column: bounded by the page, so what it holds scrolls inside it (its strip and footer stay put). `scrolls`:
 *  too low for that, so all of it scrolls. */
export function Pane({
  ref,
  scrolls = false,
  children,
}: {
  ref?: Ref<HTMLDivElement>;
  scrolls?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      ref={ref}
      // The side padding keeps the focus rings whole.
      className={`flex min-h-0 min-w-0 flex-1 flex-col ${scrolls ? "relative -mx-1 overflow-y-auto px-1" : ""}`}
    >
      {children}
    </div>
  );
}

/** The part of a pane that scrolls on its own (a listing, an image); the drill layout remembers its position per folder. */
export function PaneScroll({ children }: { children: ReactNode }) {
  return (
    <div data-pane-scroll className="min-h-0 flex-1 overflow-y-auto">
      {children}
    </div>
  );
}
