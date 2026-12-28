import { type RefObject, useLayoutEffect, useState } from "react";

export const DRILL_BELOW_REM = 46;

/** Whether the page is too narrow for the tree beside the pane. The only decider of that switch (no CSS container
 *  query). */
export const useDrill = (ref: RefObject<HTMLElement | null>): boolean =>
  useNarrow(ref, DRILL_BELOW_REM);

/**
 * Tells the element's width in rem: now, then on every resize. Always the content-box width (padding excluded), against
 * the root font size, so larger text counts as less room.
 */
export function watchWidth(el: HTMLElement, onWidth: (rem: number) => void): () => void {
  const tell = (px: number) =>
    onWidth(px / (Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16));
  const cs = getComputedStyle(el);
  tell(
    el.clientWidth -
      Number.parseFloat(cs.paddingLeft || "0") -
      Number.parseFloat(cs.paddingRight || "0"),
  );
  const observer = new ResizeObserver((entries) => {
    const last = entries.at(-1);
    if (last) tell(last.contentRect.width);
  });
  observer.observe(el);
  return () => observer.disconnect();
}

/** Whether the element is narrower than `below` rem, measured before paint. */
export function useNarrow(ref: RefObject<HTMLElement | null>, below: number): boolean {
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    if (!ref.current) return;
    return watchWidth(ref.current, (rem) => setNarrow(rem < below));
  }, [ref, below]);
  return narrow;
}

/** Whether the element is lower than `below` rem. Only for an element whose height its content doesn't set. */
export function useShort(ref: RefObject<HTMLElement | null>, below: number): boolean {
  const [short, setShort] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const tell = (px: number) =>
      setShort(
        px / (Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16) < below,
      );
    tell(el.clientHeight);
    const observer = new ResizeObserver((entries) => {
      const last = entries.at(-1);
      if (last) tell(last.contentRect.height);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, below]);
  return short;
}
