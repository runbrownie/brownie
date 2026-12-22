import { type ReactNode, useCallback, useMemo } from "react";
import { type AddSlot, ConfigList, type RowNote } from "./config-list";
import { type ConfigField, FIELD_PATHS } from "./fields";
import { placeNotes, withRest } from "./row-notes";
import { useConfigScope, useFieldNote } from "./scope";
import { WrongType } from "./section";
import { readAt, readList } from "./tolerant";

/** The list fields: each binds one list of agent.yaml to a `ConfigList`. */
export type ListFieldId = Extract<ConfigField, "skills" | "maySpawn">;

const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const NO_ROWS: ReadonlyMap<number, RowNote> = new Map();
const INDEX = /^\d+$/;

/**
 * A list field of the form (spec §13.3): the config's own items as editable rows. A value that isn't a list of strings
 * reads "Edit this in its file tab.". Issues on an item (`yaml.may_spawn.3`) show under that row.
 */
export function ListField({
  field,
  label,
  noun,
  group,
  mono,
  rowCheck,
  labelAction,
  lead,
  leadCount,
  empty,
  format,
  source,
}: {
  field: ListFieldId;
  label: string;
  noun: string;
  group?: string;
  mono?: boolean;
  /** A client rule for rows already in the list (a name Raw JSON added): a failing row gets an error note. Stable. */
  rowCheck?: (value: string) => string | undefined;
  labelAction?: (a: AddSlot) => ReactNode;
  lead?: ReactNode;
  leadCount?: number;
  empty?: ReactNode;
  format?: (value: string) => ReactNode;
  source?: (value: string) => ReactNode;
}) {
  const s = useConfigScope();
  const note = useFieldNote(field);
  const path = FIELD_PATHS[field];
  const { update } = s.actions;
  const { fieldErrors, readOnly } = s.meta;

  const onAdd = useCallback(
    (v: string) => update(path, (prev) => [...asList(prev), v]),
    [update, path],
  );
  const onRemove = useCallback(
    (i: number) => update(path, (prev) => asList(prev).filter((_, j) => j !== i)),
    [update, path],
  );

  const own = readList(readAt(s.state.doc, path));
  const ownItems = own.ok ? own.items : null;
  const items = s.state.byField.get(field)?.items;
  const { rowNotes, rest } = useMemo(() => {
    // A note on an index with no row (past the list, or a deeper path) falls back to the field's note.
    const count = ownItems?.length ?? 0;
    const { rows: m, rest } = placeNotes(items, (k) =>
      INDEX.test(k) && Number(k) < count ? Number(k) : undefined,
    );
    // A client rule's error wins over a server note on the same row: it is about the value as it is now.
    if (rowCheck && ownItems)
      ownItems.forEach((v, i) => {
        const message = rowCheck(v);
        if (message) m.set(i, { message, severity: "error" });
      });
    return { rowNotes: m.size === 0 ? NO_ROWS : m, rest };
  }, [items, rowCheck, ownItems]);
  const shown = withRest(note, rest);

  if (!own.ok) return <WrongType field={field} label={label} />;

  return (
    <ConfigList
      name={field}
      label={label}
      noun={noun}
      group={group}
      mono={mono}
      own={own.items}
      readOnly={readOnly}
      error={shown.error}
      warning={shown.warning}
      rowNotes={rowNotes}
      onAdd={onAdd}
      onRemove={onRemove}
      onReject={(m) => fieldErrors.set(field, m)}
      onInput={() => fieldErrors.change(field)}
      labelAction={labelAction}
      lead={lead}
      leadCount={leadCount}
      empty={empty}
      format={format}
      source={source}
    />
  );
}
