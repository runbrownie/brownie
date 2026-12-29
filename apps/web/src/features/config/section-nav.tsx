import { List } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { IssueIcon } from "@/components/code-editor/issue-list";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useViewerIsHuman } from "@/lib/session";
import { arrive, useArrivalTint } from "@/lib/use-arrival";
import { CONFIG_PAGE_COPY } from "./messages";
import { CONFIG_SECTIONS, type SectionId, type SectionMarks } from "./sections";

/** The sections an agent viewer never sees. */
const HUMANS_ONLY: ReadonlySet<SectionId> = new Set(["browser", "docker"]);

/** A section's name in the jump nav: its short `nav` name, else its title. */
const navName = (s: (typeof CONFIG_SECTIONS)[number]) => ("nav" in s ? s.nav : s.title);

/** The name's marks, as the tab Select spells them: "Kits (has errors, unsaved)". */
function marked(title: string, m: SectionMarks[SectionId]): string {
  const marks = [m.error && CONFIG_PAGE_COPY.hasErrors, m.dirty && CONFIG_PAGE_COPY.unsaved]
    .filter(Boolean)
    .join(", ");
  return marks ? `${title} (${marks})` : title;
}

/**
 * The jump state of the Configuration tab: the section jumped to or arrived at (no scroll-spy: scrolling never moves
 * it), a jump that scrolls there and focuses its heading, and the `?section=` arrival, which centres, focuses and tints
 * the section.
 */
export function useSectionJump(initial: SectionId | undefined) {
  const [selected, setSelected] = useState<SectionId | null>(null);
  // The `?section=` arrival's section: the tint is its alone, a later jump to another entry never moves it.
  const [arrivedId, setArrivedId] = useState<SectionId>();
  const tint = useArrivalTint();
  // A jump lands on the heading, at the top; an arrival centres the section and focuses the section itself, so the
  // inset ring and the tint share its box (DESIGN.md → Deep-link arrival).
  const jump = useCallback((id: SectionId, arriving = false) => {
    const el = document.getElementById(id);
    if (!el) return;
    setSelected(id);
    el.scrollIntoView({ block: arriving ? "center" : "start" });
    const target = arriving ? el : el.querySelector("h2");
    if (target instanceof HTMLElement) arrive(target);
  }, []);
  const { start } = tint;
  const arrivedAt = useRef<SectionId | undefined>(undefined);
  // A link's section: once per value, after the form is mounted (the editor mounts with its data).
  useEffect(() => {
    if (!initial || arrivedAt.current === initial) return;
    arrivedAt.current = initial;
    jump(initial, true);
    setArrivedId(initial);
    start();
    // The router resets the window scroll to the top after this effect; scroll again once that has settled.
    let inner = 0;
    const outer = requestAnimationFrame(() => {
      inner = requestAnimationFrame(() =>
        document.getElementById(initial)?.scrollIntoView({ block: "center" }),
      );
    });
    return () => {
      cancelAnimationFrame(outer);
      cancelAnimationFrame(inner);
    };
  }, [initial, jump, start]);
  return {
    selected,
    jump,
    arrival: { id: arrivedId, arrival: tint.arrival, onArrivedEnd: tint.onArrivedEnd },
  };
}

/**
 * The Configuration tab's jump navigation: a fixed 180px list from 40rem of the page (a container query), a Select above
 * the content below it, the Settings sub-nav's pattern. Each entry shows a dirty dot and an error mark; a long name wraps
 * inside the column, so a mark never reaches the form. The Select is navigation, not a field: "Go to section", showing
 * the section jumped to (Identity until then) behind a list icon, smaller and without the field plate, so it never
 * reads as the tab Select above it.
 */
export function SectionNav({
  marks,
  selected,
  onJump,
}: {
  marks: SectionMarks;
  selected: SectionId | null;
  onJump: (id: SectionId) => void;
}) {
  // The Browser and Docker inside sections are for humans (browser spec §8.7, T-11 §8.1): an agent viewer has no entry.
  const human = useViewerIsHuman();
  const sections = human ? CONFIG_SECTIONS : CONFIG_SECTIONS.filter((s) => !HUMANS_ONLY.has(s.id));
  return (
    <>
      <nav aria-label="Sections" className="hidden w-[11.25rem] min-w-0 @min-[40rem]:block">
        <ul className="sticky top-4 grid gap-0.5">
          {sections.map((s) => {
            const m = marks[s.id];
            const current = selected === s.id;
            return (
              <li key={s.id}>
                <button
                  type="button"
                  aria-current={current ? "location" : undefined}
                  onClick={() => onJump(s.id)}
                  className={`flex min-h-8 w-full items-center gap-1.5 rounded-md px-2.5 py-1.5 text-left text-sm leading-5 ${
                    current
                      ? "bg-selected font-medium text-foreground"
                      : "text-muted-foreground hover:bg-accent hover:text-foreground"
                  }`}
                >
                  <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{navName(s)}</span>
                  {m.error ? (
                    <>
                      <IssueIcon severity="error" />
                      <span className="sr-only">({CONFIG_PAGE_COPY.hasErrors})</span>
                    </>
                  ) : null}
                  {m.dirty ? (
                    <>
                      <span aria-hidden="true" className="size-1.5 rounded-full bg-foreground" />
                      <span className="sr-only">({CONFIG_PAGE_COPY.unsaved})</span>
                    </>
                  ) : null}
                </button>
              </li>
            );
          })}
        </ul>
      </nav>
      <div className="min-w-0 @min-[40rem]:hidden">
        <Select
          value={selected ?? CONFIG_SECTIONS[0].id} // After the list has closed, or its close takes the focus back to the trigger.
          onValueChange={(v) => setTimeout(() => onJump(v as SectionId))}
        >
          <SelectTrigger
            aria-label={CONFIG_PAGE_COPY.goToSection}
            className="h-7 w-auto max-w-full justify-start gap-1.5 border-transparent bg-transparent px-1.5 text-[0.8125rem] text-muted-foreground hover:bg-muted hover:text-foreground pointer-coarse:h-10"
          >
            <List
              aria-hidden="true"
              data-slot="section-select-icon"
              className="size-3.5 shrink-0"
            />
            <SelectValue />
          </SelectTrigger>
          {/* The pick moves focus to the section's heading: the trigger doesn't take it back. */}
          <SelectContent onCloseAutoFocus={(e) => e.preventDefault()}>
            {sections.map((s) => (
              <SelectItem key={s.id} value={s.id}>
                {marked(navName(s), marks[s.id])}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </>
  );
}
