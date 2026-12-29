import { type RefObject, useLayoutEffect, useState } from "react";

/** On the section, and on the block for what is in it: these may be at the very top of the box. */
export const OWN_BLOCK = "[scroll-margin-top:var(--own-block)]";
export const IN_BLOCK = "[&_*]:[scroll-margin-top:var(--own-block)]";

/**
 * For the block that stays at the top of the panel's scroll box while its section scrolls under it: what is focused or
 * scrolled to stops below the block, whatever its height. Returns whether content is under it now. `hasLine`: a line in
 * it comes and goes, and its height with it.
 */
export function useStickyBlock(block: RefObject<HTMLElement | null>, hasLine: boolean): boolean {
  const [covers, setCovers] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: with the line, the height is new before anything scrolls
  useLayoutEffect(() => {
    const el = block.current;
    const section = el?.parentElement;
    const box = el?.closest<HTMLElement>("[data-panel-scroll]");
    if (!el || !section || !box) return;
    const measure = () => {
      const { top, height } = el.getBoundingClientRect();
      const px = Math.ceil(height);
      box.style.scrollPaddingTop = `${px}px`;
      section.style.setProperty("--own-block", `${-px}px`);
      setCovers(top - section.getBoundingClientRect().top >= 1);
    };
    measure();
    box.addEventListener("scroll", measure, { passive: true });
    // The sections above it move it without a scroll.
    const sizes = new ResizeObserver(measure);
    for (const child of [el, ...box.children]) sizes.observe(child);
    return () => {
      box.removeEventListener("scroll", measure);
      sizes.disconnect();
    };
  }, [block, hasLine]);
  return covers;
}
