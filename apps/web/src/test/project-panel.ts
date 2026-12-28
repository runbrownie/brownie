import { act } from "@testing-library/react";
import { vi } from "vitest";
import { fakeMatchMedia } from "@/test/fake-match-media";

/** One window for each place the Project details panel can be. */
export const PANEL_WIDTH = { column: 1440, overlay: 1000, drawer: 390 } as const;
export const PANEL_MODES = ["column", "overlay", "drawer"] as const;

export const projectPanel = () => document.getElementById("project-details");

export function panelMode() {
  const el = projectPanel();
  if (!el || el.dataset.state === "closed") return "closed";
  if (el.tagName === "ASIDE") return "column";
  return el.dataset.slot === "drawer-content" ? "drawer" : "overlay";
}

/**
 * A browser window of `viewport` px beside a sidebar of `sidebar` rem, laid out as a project's page lays itself out:
 * 1.5rem at each side, and beside a column the files have 20rem less. The caller puts back the root font size,
 * `matchMedia` and the stubbed globals.
 */
export function layoutProjectPage(viewport: number, { sidebar = 16, root = 16 } = {}) {
  document.documentElement.style.fontSize = `${root}px`;
  const media = fakeMatchMedia.installWidth(viewport);
  const observed = new Map<Element, () => void>();
  let px = viewport;
  const width = (el: Element) => {
    const page = px - (px < 768 ? 0 : sidebar * root) - 3 * root;
    const beside = projectPanel()?.closest("aside");
    const shares = beside && !el.contains(beside) && beside.parentElement?.contains(el);
    return shares ? page - 20 * root : page;
  };
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private cb: ResizeObserverCallback) {}
      observe(target: Element) {
        const tell = () =>
          this.cb(
            [{ target, contentRect: { width: width(target) } } as ResizeObserverEntry],
            this as never,
          );
        observed.set(target, tell);
        tell();
      }
      unobserve() {}
      disconnect() {}
    },
  );
  const settle = () =>
    act(() => {
      for (const [el, tell] of observed) if (el.isConnected) tell();
    });
  return {
    settle,
    resize(next: number) {
      px = next;
      act(() => media.set(next));
      settle();
    },
  };
}
