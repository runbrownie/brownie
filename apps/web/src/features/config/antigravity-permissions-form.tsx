import { AGY_ACTIONS, agyRuleProblem } from "@brownie/shared";
import { CircleAlert } from "lucide-react";
import { type KeyboardEvent, useId, useState } from "react";
import { IssueIcon } from "@/components/code-editor/issue-list";
import { FieldNote, noteDescribedBy } from "@/components/field-note";
import { FieldShell } from "@/components/field-shell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { unsandboxed } from "@/features/agents/sandbox-risk";
import { AGY_RULE_CATALOGUE, type AgyAction, splitAgyRule } from "./agy-rule-catalogue";
import type { RowNote } from "./config-list";
import { EntryMenu } from "./entry-menu";
import { FIELD_PATHS } from "./fields";
import { CONFIG_COPY, CONFIG_FIELD_MSG, ANTIGRAVITY_PERMISSIONS_COPY as COPY } from "./messages";
import { useRunnerNamed } from "./sandbox-risk-state";
import { useConfigScope } from "./scope";
import { isRec, readAt, readString } from "./tolerant";

type Rule = { action: AgyAction; target: string };
/** What Brownie always denies (spec §7); the `bwn run` twins are never shown. */
const BUILT_IN: readonly Rule[] = [
  { action: "command", target: "agy logout" },
  { action: "command", target: "agy login" },
];
const GROUP_LABEL = "text-[0.8125rem] text-muted-foreground";
const ROW = "flex min-h-8 items-start gap-2 rounded-md px-2 pointer-coarse:min-h-10";

/** The `action(target)` entries of `deny`, each with its index in the file's own list (a bad entry is skipped). */
function rulesOf(agy: unknown): (Rule & { index: number; rule: string })[] {
  const list = isRec(agy) && Array.isArray(agy.deny) ? agy.deny : [];
  return list.flatMap((rule, index) => {
    const r = typeof rule === "string" ? splitAgyRule(rule) : undefined;
    return r ? [{ ...r, index, rule: rule as string }] : [];
  });
}

/**
 * Antigravity's note, first in the section (spec §16 S5): it follows the runner the page is about to save, as Codex's
 * does (a pending runner that isn't sandboxed reads the local sentence).
 */
export function AntigravityPermissionsNote() {
  const s = useConfigScope();
  const runnerNamed = useRunnerNamed();
  const runner = readString(readAt(s.state.doc, FIELD_PATHS.runner));
  const local = unsandboxed(
    runnerNamed(runner.ok ? runner.value : undefined, s.state.effective?.values.runner),
  );
  return <p className={GROUP_LABEL}>{local ? COPY.localNote : COPY.note}</p>;
}

/**
 * Antigravity's Permissions (spec §16 S5): its deny rules in antigravity.json, built like Codex's Forbidden commands,
 * then the read-only rules Brownie always adds. An antigravity.json that doesn't read as an object shows the unreadable
 * line, never an empty list someone could save over.
 */
export function AntigravityPermissionsForm() {
  const s = useConfigScope();
  if (!isRec(s.state.doc.antigravity)) return <UnreadableFile />;
  return (
    <>
      <DenyRules />
      <BuiltInRules />
    </>
  );
}

function UnreadableFile() {
  const { onShowRaw } = useConfigScope().meta;
  return (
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
          onClick={() => onShowRaw({ file: "antigravity.json" })}
        >
          {CONFIG_COPY.showInRaw}
        </Button>
      ) : null}
    </div>
  );
}

/** Which editor is open: none, the new rule's, or one row's (by its index in the file). */
type Editing = { kind: "none" } | { kind: "add" } | { kind: "edit"; index: number };
const NONE: Editing = { kind: "none" };

function DenyRules() {
  const s = useConfigScope();
  const issue = s.state.byField.get("agyDeny");
  const { update } = s.actions;
  const { readOnly, asText } = s.meta;
  const rules = rulesOf(s.state.doc.antigravity);
  const [editing, setEditing] = useState<Editing>(NONE);
  const groupId = useId();
  const editable = !(readOnly || asText);

  const write = (next: (list: unknown[]) => unknown[]) =>
    update(FIELD_PATHS.agyDeny, (prev) => next(Array.isArray(prev) ? prev : []));
  const taken = (rule: string, except?: number) =>
    rules.some((r) => r.index !== except && r.rule === rule);
  const close = () => setEditing(NONE);

  return (
    <FieldShell
      name="agyDeny"
      label={COPY.deny}
      legend
      hideLabel
      error={issue?.error}
      warning={issue?.warning}
      help={COPY.help}
    >
      {({ describedBy }) => (
        <div data-list="agyDeny" className="grid gap-1">
          <div className="flex min-h-7 items-center justify-between gap-2">
            <p id={groupId} className={GROUP_LABEL}>
              {COPY.deny} · {rules.length}
            </p>
            {editable ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                aria-describedby={describedBy}
                onClick={() => setEditing({ kind: "add" })}
              >
                Add
              </Button>
            ) : null}
          </div>
          {rules.length === 0 ? (
            editing.kind !== "add" ? (
              <p className={GROUP_LABEL}>{COPY.empty}</p>
            ) : null
          ) : (
            <ul aria-labelledby={groupId} className="grid">
              {rules.map((r) => (
                <li key={`${r.index}:${r.rule}`} className={ROW}>
                  {editing.kind === "edit" && editing.index === r.index ? (
                    <DenyRuleEditor
                      label={COPY.editLabel}
                      initial={r}
                      taken={(rule) => taken(rule, r.index)}
                      onSave={(rule) => {
                        write((list) => list.map((x, i) => (i === r.index ? rule : x)));
                        close();
                      }}
                      onCancel={close}
                    />
                  ) : (
                    <>
                      <RuleText rule={r} note={issue?.items.get(String(r.index))} />
                      {editable ? (
                        <EntryMenu
                          line={r.rule}
                          onEdit={() => setEditing({ kind: "edit", index: r.index })}
                          onRemove={() => write((list) => list.filter((_, i) => i !== r.index))}
                        />
                      ) : null}
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
          {editing.kind === "add" ? (
            <div className="px-2">
              <DenyRuleEditor
                label={COPY.addLabel}
                initial={{ action: AGY_ACTIONS[0], target: "" }}
                taken={(rule) => taken(rule)}
                onSave={(rule) => {
                  write((list) => [...list, rule]);
                  close();
                }}
                onCancel={close}
              />
            </div>
          ) : null}
        </div>
      )}
    </FieldShell>
  );
}

/** A rule as typed (never `~/` expanded): its action in plain words with its id, then the target in mono. */
function RuleText({ rule, note }: { rule: Rule; note?: RowNote | undefined }) {
  return (
    <div className="min-w-0 flex-1 py-1.5">
      <p className="flex flex-wrap items-baseline gap-x-2">
        <span
          className={GROUP_LABEL}
        >{`${AGY_RULE_CATALOGUE[rule.action].label} · ${rule.action}`}</span>
        <span className="min-w-0 font-mono text-[0.8125rem] whitespace-pre-wrap [overflow-wrap:anywhere]">
          {rule.target}
        </span>
      </p>
      {note ? (
        <p
          className={`flex items-start gap-1.5 pt-1 text-[0.8125rem] ${note.severity === "error" ? "text-destructive" : "text-foreground"}`}
        >
          <IssueIcon severity={note.severity} />
          <span className="min-w-0 [overflow-wrap:anywhere]">{note.message}</span>
        </p>
      ) : null}
    </div>
  );
}

/**
 * One rule's editor: the action, then the target with that action's placeholder and help. Save (or Enter) checks the
 * rule as agy will get it, before `~/` is expanded; a refused rule keeps the editor open with the reason in place of
 * the help. Escape and Cancel drop it. The target takes focus when it opens.
 */
function DenyRuleEditor({
  label,
  initial,
  taken,
  onSave,
  onCancel,
}: {
  label: string;
  initial: Rule;
  taken(rule: string): boolean;
  onSave(rule: string): void;
  onCancel(): void;
}) {
  const [action, setAction] = useState(initial.action);
  const [target, setTarget] = useState(initial.target);
  const [error, setError] = useState<string>();
  const noteId = useId();
  const entry = AGY_RULE_CATALOGUE[action];

  function save() {
    const t = target.trim();
    if (t === "") return;
    const rule = `${action}(${t})`;
    const problem = agyRuleProblem(rule) ?? (taken(rule) ? CONFIG_FIELD_MSG.duplicate : undefined);
    if (problem) setError(problem);
    else onSave(rule);
  }
  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter") {
      e.preventDefault();
      save();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    }
  }
  return (
    <div className="grid min-w-0 flex-1 gap-1.5 py-1">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Select
          value={action}
          onValueChange={(v) => {
            setAction(v as AgyAction);
            setError(undefined);
          }}
        >
          <SelectTrigger aria-label={COPY.actionLabel} className="w-auto shrink-0">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {AGY_ACTIONS.map((a) => (
              <SelectItem key={a} value={a} description={<code className="font-mono">{a}</code>}>
                {AGY_RULE_CATALOGUE[a].label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Input
          autoFocus
          value={target}
          placeholder={entry.placeholder}
          aria-label={label}
          aria-describedby={noteDescribedBy(noteId, { help: entry.help, error })}
          aria-invalid={error ? true : undefined}
          autoComplete="off"
          spellCheck={false}
          className="min-w-40 flex-1 font-mono"
          onChange={(e) => {
            setTarget(e.target.value);
            setError(undefined);
          }}
          onKeyDown={onKeyDown}
        />
        <Button type="button" variant="ghost" inForm onClick={save}>
          Save
        </Button>
        <Button type="button" variant="ghost" inForm onClick={onCancel}>
          Cancel
        </Button>
      </div>
      <FieldNote id={noteId} help={entry.help} error={error} />
    </div>
  );
}

/** The rules Brownie always adds (spec §16 S5), read-only: "Built in · 2". */
function BuiltInRules() {
  const groupId = useId();
  return (
    <div className="grid gap-1">
      <p id={groupId} className="flex min-h-7 items-center text-[0.8125rem] text-muted-foreground">
        {COPY.builtIn} · {BUILT_IN.length}
      </p>
      <ul aria-labelledby={groupId} className="grid">
        {BUILT_IN.map((r) => (
          <li key={r.target} className={ROW}>
            <RuleText rule={r} />
          </li>
        ))}
      </ul>
    </div>
  );
}
