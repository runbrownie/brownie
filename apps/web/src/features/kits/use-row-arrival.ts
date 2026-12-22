import { useEffect, useRef } from "react";
import { arrive, useArrivalTint } from "@/lib/use-arrival";

/** What a link into the kit editor names (`?env=NAME`, `?mcp=NAME`, `?skill=NAME`): the row it arrives at. */
export type RowTarget = {
  env?: string | undefined;
  mcp?: string | undefined;
  skill?: string | undefined;
};

/** The capability row a target names, as the sections mark them. */
export function rowSelector(t: RowTarget): string | undefined {
  if (t.env) return `[data-env-row="${CSS.escape(t.env)}"]`;
  if (t.mcp) return `[data-mcp-row="${CSS.escape(t.mcp)}"]`;
  if (t.skill) return `[data-list="skills"] [data-row-value="${CSS.escape(t.skill)}"]`;
  return undefined;
}

/**
 * A deep-linked capability row (DESIGN.md → Rows): once it is on screen it scrolls to the centre, takes focus with the
 * inset ring and holds the 6% signal tint for 2s of visible time, fading over 300ms. Once per target: a later render
 * (a refetch, an edit) never scrolls again. The sections own their rows, so the tint is set on the found element.
 */
export function useRowArrival(selector: string | undefined) {
  const { arrival, start, onArrivedEnd } = useArrivalTint();
  const row = useRef<HTMLElement | null>(null);
  const served = useRef<string | undefined>(undefined);
  // Every commit until the row exists: the form renders its rows from the loaded files.
  useEffect(() => {
    if (!selector || served.current === selector) return;
    const el = document.querySelector<HTMLElement>(selector);
    if (!el) return;
    served.current = selector;
    row.current?.removeAttribute("data-arrived");
    row.current = el;
    el.scrollIntoView({ block: "center" }); // arrive() focuses without scrolling
    arrive(el);
    // Set here too: a second arrival while the first still holds "on" changes no state.
    el.setAttribute("data-arrived", "");
    start();
  });
  useEffect(() => {
    const el = row.current;
    if (!el) return;
    if (!arrival) {
      el.removeAttribute("data-arrived");
      return;
    }
    el.setAttribute("data-arrived", arrival === "fading" ? "fading" : "");
    if (arrival !== "fading") return;
    const end = (e: TransitionEvent) => {
      if (e.target !== el || (e.propertyName && e.propertyName !== "opacity")) return;
      onArrivedEnd();
    };
    el.addEventListener("transitionend", end);
    return () => el.removeEventListener("transitionend", end);
  }, [arrival, onArrivedEnd]);
}
