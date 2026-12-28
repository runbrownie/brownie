import { X } from "lucide-react";
import {
  type ChangeEvent,
  type KeyboardEvent,
  memo,
  type ReactNode,
  useCallback,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { IssueIcon } from "@/components/code-editor/issue-list";
import { FieldShell } from "@/components/field-shell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { CONFIG_FIELD_MSG } from "./messages";

type Props = {
  /** The field id: the add input is `field-<name>`. */
  name: string;
  label: string;
  /** "allow rule": the remove label reads "Remove allow rule 3". */
  noun: string;
  /** The editable rows. */
  own: readonly string[];
  /**
   * The rows' group label ("This agent"): the rows sit under "This agent · n", with `labelAction` on that line (spec
   * §13.3, a capability section's own group). Without one the rows sit under the legend, `labelAction` beside it.
   */
  group?: string;
  /** Rules, names and commands are mono; prose is Geist. */
  mono?: boolean;
  readOnly?: boolean;
  error?: string;
  warning?: string;
  /** Notes for single rows (a server issue on a row), by index in `own`. */
  rowNotes?: ReadonlyMap<number, RowNote>;
  placeholder?: string;
  /** A rule for one new item (an item's own format); its message goes to `onReject`. */
  check?: (value: string) => string | undefined;
  onAdd: (value: string) => void;
  onRemove: (index: number) => void;
  /** A refused add: a duplicate or a failed `check`. The caller shows the message in the field note. */
  onReject: (message: string) => void;
  /** The add input changed: the caller clears a refused-add note. */
  onInput: () => void;
  /** A picker in place of the add input (skills, secrets, profiles): it calls `add` with the picked value. */
  renderAdd?: (a: AddSlot) => ReactNode;
  /**
   * A ghost action instead of the add input: on the group's line, or beside the legend without a group. Rows append
   * below it, so it never moves. Takes the slot because the picker needs the field's wiring.
   */
  labelAction?: (a: AddSlot) => ReactNode;
  /** Read-only rows of the same group, above the editable ones (an agent's bundled skills), and how many they are. */
  lead?: ReactNode;
  leadCount?: number;
  /** In place of the rows while there are none (Spawning's "Off"). */
  empty?: ReactNode;
  /** A row's text from its value. A stable function: rows are memoised. */
  format?: (value: string) => ReactNode;
  /** A row's line 2 from its value (an own value overriding a kit's), or null. A stable function. */
  source?: (value: string) => ReactNode;
};

/** What a custom add control gets: the field's id and note wiring, and the add that checks duplicates. */
export type AddSlot = {
  id: string;
  describedBy?: string;
  invalid: boolean;
  /** Adds `value` (duplicates and the list's check refused). `scroll: false` leaves the page where it is (a popover open). */
  add: (value: string, opts?: { scroll?: boolean }) => void;
  /** Scrolls a row of this agent into view (a picker does it once it closes). */
  reveal: (value: string) => void;
  /** Removes this list's own `value`, if it has it (a picker unticking what it added). Focus stays where it is. */
  remove: (value: string) => void;
};

export type RowNote = { message: string; severity: "error" | "warning" };

/** Row keys by value; a repeated value (only Raw JSON can make one) gets a counted key. */
function keysFor(prefix: string, values: readonly string[]): string[] {
  const seen = new Map<string, number>();
  return values.map((v) => {
    const n = (seen.get(v) ?? 0) + 1;
    seen.set(v, n);
    return n === 1 ? `${prefix}${v}` : `${prefix}${v}#${n}`;
  });
}

const ROW =
  "flex min-h-8 items-start gap-2 rounded-md px-2 pointer-coarse:min-h-10 focus-visible:outline-2 focus-visible:outline-offset-[-2px]";
const VALUE = "min-w-0 flex-1 py-1.5 text-sm [overflow-wrap:anywhere]";
const MONO = "font-mono text-[0.8125rem]";

const Row = memo(function Row({
  rowKey,
  value,
  index,
  noun,
  mono,
  note,
  format,
  source,
  register,
  onRemove,
}: {
  rowKey: string;
  value: string;
  index: number;
  noun: string;
  mono?: boolean;
  note?: RowNote;
  format?: (value: string) => ReactNode;
  source?: (value: string) => ReactNode;
  register: (key: string, el: HTMLLIElement | null) => void;
  /** Absent on read-only rows (a read-only form): no remove button. */
  onRemove?: (index: number) => void;
}) {
  const noteId = useId();
  return (
    <li
      ref={(el) => {
        register(rowKey, el);
        return () => register(rowKey, null);
      }}
      // A `?skill=` arrival (DESIGN.md → Rows) finds the row by its value, focuses it and tints it.
      data-row-value={value}
      tabIndex={-1}
      className={ROW}
    >
      <div className="min-w-0 flex-1">
        <p className={cn(VALUE, mono && !format && MONO)}>{format ? format(value) : value}</p>
        {source?.(value)}
        {note ? (
          <p
            id={noteId}
            className={cn(
              "flex items-start gap-1.5 pb-1 text-[0.8125rem]",
              note.severity === "error" ? "text-destructive" : "text-foreground",
            )}
          >
            <IssueIcon severity={note.severity} />
            <span className="min-w-0 [overflow-wrap:anywhere]">{note.message}</span>
          </p>
        ) : null}
      </div>
      {onRemove ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="mt-0.5"
          aria-label={`Remove ${noun} ${index + 1}`}
          aria-describedby={note ? noteId : undefined}
          onClick={() => onRemove(index)}
        >
          <X aria-hidden="true" />
        </Button>
      ) : null}
    </li>
  );
});

/** Every list on the Configuration form (spec §13.3): skills, spawnable profiles. */
export function ConfigList({
  name,
  label,
  noun,
  own,
  group,
  mono,
  readOnly,
  error,
  warning,
  rowNotes,
  placeholder,
  check,
  onAdd,
  onRemove,
  onReject,
  onInput,
  renderAdd,
  labelAction,
  lead,
  leadCount = 0,
  empty,
  format,
  source,
}: Props) {
  const [text, setText] = useState("");
  const rows = useRef(new Map<string, HTMLLIElement>());
  const input = useRef<HTMLInputElement>(null);
  const ownListEl = useRef<HTMLUListElement>(null);
  const groupId = useId();

  const register = useCallback((key: string, el: HTMLLIElement | null) => {
    if (el) rows.current.set(key, el);
    else rows.current.delete(key);
  }, []);

  const ownKeys = useMemo(() => keysFor("o:", own), [own]);
  // For duplicate checks in O(1) (L2).
  const ownSet = useMemo(() => new Set(own), [own]);

  // Stable while `onRemove` is, so the memoised rows skip a render when the list changes around them.
  const remove = useCallback(
    (index: number) => {
      flushSync(() => onRemove(index));
      // After the commit, the next row sits at the removed row's index. Looked up by position, not key: a repeated
      // value's counted key (`o:a#2`) shifts when an earlier copy goes.
      const btn = ownListEl.current?.children[index]?.querySelector("button");
      // No rows left: the add input, else (a picker instead of one) the label action's trigger, `field-<name>`.
      (btn ?? input.current ?? document.getElementById(`field-${name}`))?.focus();
    },
    [onRemove, name],
  );

  const reveal = (value: string) =>
    rows.current.get(`o:${value}`)?.scrollIntoView({ block: "nearest" });

  const commit = (raw: string, { scroll = true }: { scroll?: boolean } = {}): boolean => {
    const v = raw.trim();
    if (!v) return false;
    if (ownSet.has(v)) {
      onReject(CONFIG_FIELD_MSG.duplicate);
      reveal(v);
      return false;
    }
    const bad = check?.(v);
    if (bad) {
      onReject(bad);
      return false;
    }
    flushSync(() => onAdd(v));
    if (scroll) reveal(v);
    return true;
  };
  const add = () => {
    if (commit(text)) setText("");
  };
  // Read through a ref: a picker removes several values in one go, and each removal re-renders (flushSync) before
  // the next looks up its index.
  const ownNow = useRef(own);
  ownNow.current = own;
  const removeValue = (value: string) => {
    const at = ownNow.current.indexOf(value);
    if (at >= 0) flushSync(() => onRemove(at));
  };

  const ownList =
    own.length === 0 && leadCount === 0 && empty ? (
      empty
    ) : (
      <ul ref={ownListEl} aria-labelledby={group ? `${groupId}-own` : undefined} className="grid">
        {own.map((v, i) => (
          <Row
            key={ownKeys[i]}
            rowKey={ownKeys[i] as string}
            value={v}
            index={i}
            noun={noun}
            mono={mono}
            note={rowNotes?.get(i)}
            format={format}
            source={source}
            register={register}
            onRemove={readOnly ? undefined : remove}
          />
        ))}
      </ul>
    );

  return (
    <FieldShell
      name={name}
      label={label}
      legend
      // With a group the section heading names the list and the group row counts it: no second visible label.
      hideLabel={Boolean(group)}
      error={error}
      warning={warning}
      legendAction={
        !readOnly && labelAction && !group
          ? (a) => labelAction({ ...a, add: commit, reveal, remove: removeValue })
          : undefined
      }
    >
      {({ id, describedBy, invalid }) => {
        const slot: AddSlot = {
          id,
          describedBy,
          invalid,
          add: commit,
          reveal,
          remove: removeValue,
        };
        const action = readOnly || !group ? null : labelAction?.(slot);
        return (
          <div data-list={name} className="grid gap-2">
            {group ? (
              <div className="grid gap-1">
                <div className="flex min-h-7 items-center justify-between gap-2 max-[16rem]:flex-wrap">
                  <p id={`${groupId}-own`} className="text-[0.8125rem] text-muted-foreground">
                    {group} · {own.length + leadCount}
                  </p>
                  {action}
                </div>
                {lead}
                {ownList}
              </div>
            ) : (
              <>
                {lead}
                {ownList}
              </>
            )}
            {readOnly || labelAction ? null : renderAdd ? (
              renderAdd(slot)
            ) : (
              <div className="flex items-center gap-2">
                <Input
                  ref={input}
                  id={id}
                  value={text}
                  placeholder={placeholder}
                  aria-label={`Add ${noun}`}
                  aria-describedby={describedBy}
                  aria-invalid={invalid || undefined}
                  className={cn(mono && "font-mono")}
                  onChange={(e: ChangeEvent<HTMLInputElement>) => {
                    setText(e.target.value);
                    onInput();
                  }}
                  onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      add();
                    }
                  }}
                />
                <Button type="button" variant="ghost" inForm onClick={add}>
                  Add
                </Button>
              </div>
            )}
          </div>
        );
      }}
    </FieldShell>
  );
}
