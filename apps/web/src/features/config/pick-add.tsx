import { type ReactElement, type ReactNode, useMemo, useRef, useState } from "react";
import { Combobox, type ComboOption } from "@/components/ui/combobox";
import type { AddSlot } from "./config-list";

/** The empty text of a picker over a query: loading, failed, or nothing left to add. */
export const pickEmpty = (q: { isPending: boolean; isError: boolean }, none: string): string =>
  q.isError ? "Couldn't load the list." : q.isPending ? "Loading…" : none;

/**
 * A list's multi-pick add (skills): a caller trigger opens a Combobox that stays open across picks. A pick adds
 * through the list's own add without scrolling the page; the last added row scrolls into view once the popover
 * closes. "Added <name>" is announced from a polite live region next to the trigger, outside the popover, so it
 * survives the close.
 */
export function PickAddMany({
  slot,
  label,
  options,
  emptyText,
  noMatchesText,
  renderOption,
  renderGroup,
  groupRows,
  noun,
  footer,
  picked,
  trigger,
  onPick,
  refusalExtra,
  onHighlight,
  said: outcome,
  onOpenChange,
}: {
  slot: AddSlot;
  label: string;
  options: ComboOption[];
  emptyText: string;
  /** What a filter that matches nothing says, in place of "No matches.". */
  noMatchesText?: string;
  renderOption?: (o: ComboOption) => ReactNode;
  renderGroup?: (group: string, match?: [number, number]) => ReactNode;
  /** Each group is a row, collapsed on opening, whose box adds or removes all of it; options show checkboxes. */
  groupRows?: boolean;
  /** What the options are, for a group's counts and announcements ("Added 12 skills"). */
  noun?: { one: string; many: string };
  footer?: ReactNode;
  /** Every name already in the list (this agent's and the profile's). */
  picked: readonly string[];
  trigger: ReactElement;
  /** A rule a pick must pass: a refusal message (shown in the footer and announced) stops the add. Stable. */
  onPick?: (value: string) => string | undefined;
  /**
   * What sits under a refusal (an action that gets past it). `accept` is called once the caller has added the value
   * itself: it clears the refusal and marks the value as the one to reveal on close.
   */
  refusalExtra?: (value: string, accept: () => void) => ReactNode;
  /** The option under the highlight (hover or arrow keys) while open; "" when none or right after a pick. */
  onHighlight?: (value: string) => void;
  /** For adds that take time: the live region says this, and a pick by itself isn't announced as added. */
  said?: string;
  onOpenChange?: (open: boolean) => void;
}) {
  // `picked` may be a fresh array each render (the draft is read tolerantly): its joined names are the key.
  const key = picked.join("\0");
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` is the primitive form of `picked`
  const added = useMemo(() => new Set(picked), [key]);
  const [said, setSaid] = useState("");
  const [refused, setRefused] = useState("");
  const [refusedValue, setRefusedValue] = useState("");
  // With group rows the boxes untick: picking an added skill again removes it from the list.
  const remove = groupRows ? slot.remove : undefined;
  const last = useRef<string>(undefined);
  // One pick or a group's tick: each value passes `onPick` on its own; the first refusal stays shown (a later value
  // that passes doesn't clear it) and is announced in place of the combobox's "Added …", after what did get added.
  const add = (values: readonly string[]) => {
    let why: string | undefined;
    let whyValue = "";
    const done: string[] = [];
    for (const v of values) {
      const no = onPick?.(v);
      if (no) {
        if (why === undefined) {
          why = no;
          whyValue = v;
        }
        continue;
      }
      last.current = v;
      slot.add(v, { scroll: false });
      done.push(v);
    }
    setRefused(why ?? "");
    setRefusedValue(why ? whyValue : "");
    if (!why) return;
    const many = done.length === 1 ? done[0] : `${done.length} ${noun?.many ?? "items"}`;
    setSaid(done.length > 0 ? `Added ${many}. ${why}` : why);
  };
  const addRef = useRef(add);
  addRef.current = add;
  const waits = outcome !== undefined;
  const multiple = useMemo(
    () => ({
      added,
      announce: waits ? () => {} : setSaid,
      groupRows,
      noun,
      remove,
      addMany: (values: string[]) => addRef.current(values),
    }),
    [added, groupRows, noun, remove, waits],
  );
  return (
    <>
      <Combobox
        value=""
        onValueChange={(v) => add([v])}
        options={options}
        emptyText={emptyText}
        noMatchesText={noMatchesText}
        aria-label={label}
        renderOption={renderOption}
        renderGroup={renderGroup}
        footer={
          refused ? (
            <>
              {footer}
              <p className="border-t border-border px-3 py-2 text-xs text-foreground">{refused}</p>
              {refusalExtra?.(refusedValue, () => {
                last.current = refusedValue;
                setRefused("");
                setRefusedValue("");
                setSaid(`Added ${refusedValue}`);
              })}
            </>
          ) : (
            footer
          )
        }
        multiple={multiple}
        onHighlight={onHighlight}
        trigger={trigger}
        onOpen={() => {
          setSaid("");
          setRefused("");
          onOpenChange?.(true);
        }}
        onClose={() => {
          onOpenChange?.(false);
          if (last.current !== undefined) slot.reveal(last.current);
          last.current = undefined;
        }}
      />
      <span role="status" className="sr-only">
        {outcome ?? said}
      </span>
    </>
  );
}
