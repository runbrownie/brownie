import type { RunnerListItem, RunnerStatus } from "@brownie/shared";
import { TriangleAlert } from "lucide-react";
import { type ReactNode, useId } from "react";
import { FieldNote } from "@/components/field-note";
import { ReadOnlyLine } from "@/components/read-only-line";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { FullAccessBadge } from "@/features/agents/sandbox-risk";
import { RUNNER_COPY } from "./messages";
import { RunnerKindLine } from "./runner-list";

/** A runner's label with its status word when it isn't ready: "This machine (Host) · Unavailable". */
export function runnerItemLabel(r: { label: string; status: RunnerStatus }): string {
  if (r.status === "unavailable") return `${r.label} · ${RUNNER_COPY.unavailable}`;
  if (r.status === "unreachable") return `${r.label} · ${RUNNER_COPY.unreachable}`;
  return r.label;
}

const UNSET = "__team_default";

/** A profile's or kit's unset option: the team's default runner, named. */
export type TeamDefaultOption = { label: string; select(): void };

/** An item's second line (design D2): the reason when it can't be used, else what it is, and the badge for a runner that isn't sandboxed. */
function ItemLine({ runner }: { runner: RunnerListItem }) {
  return (
    <span className="flex min-w-0 items-center gap-x-2">
      <span className="truncate">
        {runner.reason && runner.status !== "ready" ? (
          runner.reason
        ) : (
          <RunnerKindLine runner={runner} />
        )}
      </span>
      {runner.capabilities.sandboxed ? null : <FullAccessBadge />}
    </span>
  );
}

/**
 * The runner Select (design D2): each item names the runner with its status word, then what it is, and the badge when it
 * isn't sandboxed. An unreachable runner is choosable and says its agent won't start until it's back.
 * `teamDefault` adds the unset option first, for a profile or kit.
 */
export function RunnerSelect({
  options,
  value,
  onChange,
  handle,
  teamDefault,
  id,
  describedBy,
  invalid,
}: {
  options: readonly RunnerListItem[];
  /** The chosen runner's name; undefined is the team default (with `teamDefault`). */
  value: string | undefined;
  onChange(name: string): void;
  /**
   * The agent this runner is for, named in the unreachable note: "" for a new agent with no handle yet, undefined
   * for a profile (no agent).
   */
  handle?: string | undefined;
  teamDefault?: TeamDefaultOption | undefined;
  id?: string | undefined;
  describedBy?: string | undefined;
  invalid?: boolean | undefined;
}) {
  const noteId = useId();
  const chosen = options.find((r) => r.name === value);
  const unreachable = chosen?.status === "unreachable" ? chosen : undefined;
  return (
    <div className="grid gap-1.5">
      <Select
        value={value ?? (teamDefault ? UNSET : "")}
        onValueChange={(v) => (v === UNSET ? teamDefault?.select() : onChange(v))}
      >
        <SelectTrigger
          id={id}
          aria-label={RUNNER_COPY.label}
          aria-describedby={
            [describedBy, unreachable ? noteId : undefined].filter(Boolean).join(" ") || undefined
          }
          aria-invalid={invalid || undefined}
        >
          <span className="flex min-w-0 items-center gap-x-2">
            <SelectValue />
            {chosen && !chosen.capabilities.sandboxed ? <FullAccessBadge /> : null}
          </span>
        </SelectTrigger>
        <SelectContent>
          {teamDefault ? (
            <SelectItem value={UNSET}>{RUNNER_COPY.teamDefault(teamDefault.label)}</SelectItem>
          ) : null}
          {options.map((r) => (
            <SelectItem
              key={r.name}
              value={r.name}
              textValue={runnerItemLabel(r)}
              description={<ItemLine runner={r} />}
            >
              {runnerItemLabel(r)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {unreachable ? (
        <p id={noteId} className="flex items-start gap-1.5 text-[0.8125rem] leading-5">
          <TriangleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-warning" />
          <span>{RUNNER_COPY.unreachableNote(unreachable.label, handle)}</span>
        </p>
      ) : null}
    </div>
  );
}

/** A spawned agent's runner (design A6): a read-only line, with the note that it runs on its spawner's. `children` sit beside the line (its badge). */
export function SpawnedRunnerLine({
  label,
  noteId,
  children,
}: {
  label: string;
  noteId: string;
  children?: ReactNode;
}) {
  return (
    <div data-field="" className="grid min-w-0 gap-1.5">
      <div className="flex min-h-7 flex-wrap items-center gap-x-3">
        <ReadOnlyLine label={RUNNER_COPY.label} describedBy={`${noteId}-help`}>
          {label}
        </ReadOnlyLine>
        {children}
      </div>
      <FieldNote id={noteId} help={RUNNER_COPY.spawned} />
    </div>
  );
}
