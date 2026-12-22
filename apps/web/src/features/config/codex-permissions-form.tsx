import { CircleAlert, MoreHorizontal } from "lucide-react";
import { type KeyboardEvent, useId, useRef, useState } from "react";
import { IssueIcon } from "@/components/code-editor/issue-list";
import { FieldShell } from "@/components/field-shell";
import {
  AdaptiveMenu,
  AdaptiveMenuContent,
  AdaptiveMenuItem,
  AdaptiveMenuTrigger,
} from "@/components/ui/adaptive-menu";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { StaticValue } from "@/features/agents/identity";
import { unsandboxed } from "@/features/agents/sandbox-risk";
import { FIELD_PATHS } from "./fields";
import { toArgv, toLine } from "./forbidden-line";
import { CONFIG_FIELD_MSG, CODEX_PERMISSIONS_COPY as COPY } from "./messages";
import { useRunnerNamed } from "./sandbox-risk-state";
import { useConfigScope, useFieldNote } from "./scope";
import { isRec, readAt, readString } from "./tolerant";

const VALUE =
  "min-w-0 flex-1 py-1.5 font-mono text-[0.8125rem] whitespace-pre-wrap [overflow-wrap:anywhere]";

/** The valid entries of `forbidden_commands`, each with its index in the file's own list (a bad entry is skipped). */
function entriesOf(codex: unknown): { index: number; argv: string[] }[] {
  const list =
    isRec(codex) && Array.isArray(codex.forbidden_commands) ? codex.forbidden_commands : [];
  return list.flatMap((a, index) =>
    Array.isArray(a) && a.length > 0 && a.every((t) => typeof t === "string")
      ? [{ index, argv: a as string[] }]
      : [],
  );
}

/**
 * Codex's Permissions (spec §17.2, §9.1): its two settings in codex.toml, with no mode field. The note (first in the
 * section) follows the
 * runner the page is about to save (a pending runner that isn't sandboxed reads the local sentence). Web search is On unless the file
 * says `disabled`. Forbidden commands follow the Configuration-lists pattern: the count in the group label, a ghost
 * Add in that row, a ⋯ menu per entry. The raw tab edits the file itself.
 */
export function CodexPermissionsNote() {
  const s = useConfigScope();
  const runnerNamed = useRunnerNamed();
  const runner = readString(readAt(s.state.doc, FIELD_PATHS.runner));
  const local = unsandboxed(
    runnerNamed(runner.ok ? runner.value : undefined, s.state.effective?.values.runner),
  );
  return (
    <p className="text-[0.8125rem] text-muted-foreground">{local ? COPY.localNote : COPY.note}</p>
  );
}

export function CodexPermissionsForm() {
  const s = useConfigScope();
  const { doc } = s.state;
  const { onShowRaw } = s.meta;
  return (
    <>
      {doc.codex === undefined ? (
        <div className="grid gap-1">
          <p className="flex items-start gap-1.5 text-[0.8125rem] leading-[1.125rem] text-destructive">
            <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
            {COPY.unreadable}
          </p>
          {onShowRaw ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="justify-self-start"
              onClick={() => onShowRaw({ file: "codex.toml" })}
            >
              Show in file
            </Button>
          ) : null}
        </div>
      ) : (
        <>
          <WebSearchField />
          <ForbiddenCommands />
        </>
      )}
    </>
  );
}

function WebSearchField() {
  const s = useConfigScope();
  const note = useFieldNote("codexWebSearch");
  const name = useId();
  const { update } = s.actions;
  const off = readString(readAt(s.state.doc, FIELD_PATHS.codexWebSearch));
  const value = off.ok && off.value === "disabled" ? "off" : "on";
  if (s.meta.asText)
    return (
      <StaticValue
        label={COPY.webSearch}
        name="codexWebSearch"
        error={note.error}
        warning={note.warning}
      >
        {value === "on" ? "On" : "Off"}
      </StaticValue>
    );
  return (
    <FieldShell
      name="codexWebSearch"
      label={COPY.webSearch}
      plainLabel
      error={note.error}
      warning={note.warning}
    >
      {({ id, describedBy, invalid }) => (
        <SegmentedControl
          id={id}
          invalid={invalid}
          legend={COPY.webSearch}
          name={name}
          value={value}
          describedBy={describedBy}
          options={[
            { value: "on", label: "On" },
            { value: "off", label: "Off" },
          ]}
          onChange={(v) => {
            if (s.meta.readOnly) return;
            // On is Codex's default: it is the key's absence.
            update(FIELD_PATHS.codexWebSearch, () => (v === "off" ? "disabled" : undefined));
          }}
        />
      )}
    </FieldShell>
  );
}

function ForbiddenCommands() {
  const s = useConfigScope();
  const issue = s.state.byField.get("forbiddenCommands");
  const { update } = s.actions;
  const { readOnly, asText } = s.meta;
  const entries = entriesOf(s.state.doc.codex);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<number | null>(null);
  const [refused, setRefused] = useState<string>();
  const groupId = useId();

  const write = (next: (list: string[][]) => string[][]) =>
    update(FIELD_PATHS.forbiddenCommands, (prev) =>
      next(Array.isArray(prev) ? (prev as string[][]) : []),
    );
  // Entries are literal argv lists: two are the same only when every token is.
  const taken = (argv: string[], except?: number) =>
    entries.some((e) => e.index !== except && JSON.stringify(e.argv) === JSON.stringify(argv));

  function commit(line: string, at: number | null) {
    const argv = toArgv(line);
    if ("error" in argv) {
      setRefused(argv.error);
      return;
    }
    if (argv.length === 0) return;
    if (taken(argv, at ?? undefined)) {
      setRefused(CONFIG_FIELD_MSG.duplicate);
      return;
    }
    setRefused(undefined);
    write((list) => (at === null ? [...list, argv] : list.map((a, i) => (i === at ? argv : a))));
    setAdding(false);
    setEditing(null);
  }

  const error = refused ?? issue?.error;
  return (
    <FieldShell
      name="forbiddenCommands"
      label={COPY.forbidden}
      legend
      hideLabel
      error={error}
      warning={issue?.warning}
      help={COPY.help}
    >
      {({ describedBy, invalid }) => (
        <div data-list="forbiddenCommands" className="grid gap-2">
          <div className="grid gap-1">
            <div className="flex min-h-7 items-center justify-between gap-2">
              <p id={groupId} className="text-[0.8125rem] text-muted-foreground">
                {COPY.forbidden} · {entries.length}
              </p>
              {readOnly || asText ? null : (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  aria-describedby={describedBy}
                  onClick={() => {
                    setRefused(undefined);
                    setEditing(null);
                    setAdding(true);
                  }}
                >
                  Add
                </Button>
              )}
            </div>
            {entries.length === 0 && !adding ? (
              <p className="text-[0.8125rem] text-muted-foreground">{COPY.empty}</p>
            ) : (
              <ul aria-labelledby={groupId} className="grid">
                {entries.map((e) => {
                  const line = toLine(e.argv);
                  const note = issue?.items.get(String(e.index));
                  return (
                    <li
                      key={`${e.index}:${line}`}
                      className="flex min-h-8 items-start gap-2 rounded-md px-2 pointer-coarse:min-h-10"
                    >
                      {editing === e.index ? (
                        <EntryInput
                          label="Edit forbidden command"
                          initial={line}
                          invalid={invalid}
                          describedBy={describedBy}
                          onCommit={(v) => commit(v, e.index)}
                          onCancel={() => {
                            setRefused(undefined);
                            setEditing(null);
                          }}
                        />
                      ) : (
                        <div className="min-w-0 flex-1">
                          <p className={VALUE}>{line}</p>
                          {note ? (
                            <p
                              className={`flex items-start gap-1.5 pb-1 text-[0.8125rem] ${note.severity === "error" ? "text-destructive" : "text-foreground"}`}
                            >
                              <IssueIcon severity={note.severity} />
                              <span className="min-w-0 [overflow-wrap:anywhere]">
                                {note.message}
                              </span>
                            </p>
                          ) : null}
                        </div>
                      )}
                      {readOnly || asText || editing === e.index ? null : (
                        <EntryMenu
                          line={line}
                          onEdit={() => {
                            setRefused(undefined);
                            setAdding(false);
                            setEditing(e.index);
                          }}
                          onRemove={() => write((list) => list.filter((_, i) => i !== e.index))}
                        />
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            {adding ? (
              <div className="px-2">
                <EntryInput
                  label="Add forbidden command"
                  initial=""
                  invalid={invalid}
                  describedBy={describedBy}
                  onCommit={(v) => commit(v, null)}
                  onCancel={() => {
                    setRefused(undefined);
                    setAdding(false);
                  }}
                />
              </div>
            ) : null}
          </div>
        </div>
      )}
    </FieldShell>
  );
}

/** One entry's editor: Enter keeps it, Escape drops it, the buttons do the same. Takes focus when it opens. */
function EntryInput({
  label,
  initial,
  invalid,
  describedBy,
  onCommit,
  onCancel,
}: {
  label: string;
  initial: string;
  invalid: boolean;
  describedBy?: string | undefined;
  onCommit(value: string): void;
  onCancel(): void;
}) {
  const [text, setText] = useState(initial);
  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter") {
      e.preventDefault();
      onCommit(text);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    }
  }
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2">
      <Input
        autoFocus
        value={text}
        aria-label={label}
        aria-describedby={describedBy}
        aria-invalid={invalid || undefined}
        autoComplete="off"
        spellCheck={false}
        className="font-mono"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
      />
      <Button type="button" variant="ghost" inForm onClick={() => onCommit(text)}>
        Save
      </Button>
      <Button type="button" variant="ghost" inForm onClick={onCancel}>
        Cancel
      </Button>
    </div>
  );
}

function EntryMenu({ line, onEdit, onRemove }: { line: string; onEdit(): void; onRemove(): void }) {
  // Edit opens an input that takes focus itself; Remove returns focus to the trigger's place (the menu's default).
  const toInput = useRef(false);
  return (
    <AdaptiveMenu title={line}>
      <AdaptiveMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="mt-0.5"
          aria-label={`More actions for ${line}`}
        >
          <MoreHorizontal aria-hidden="true" />
        </Button>
      </AdaptiveMenuTrigger>
      <AdaptiveMenuContent
        align="end"
        onCloseAutoFocus={(e) => {
          if (!toInput.current) return;
          toInput.current = false;
          e.preventDefault();
        }}
      >
        <AdaptiveMenuItem
          onSelect={() => {
            toInput.current = true;
            onEdit();
          }}
        >
          Edit
        </AdaptiveMenuItem>
        <AdaptiveMenuItem onSelect={onRemove}>Remove</AdaptiveMenuItem>
      </AdaptiveMenuContent>
    </AdaptiveMenu>
  );
}
