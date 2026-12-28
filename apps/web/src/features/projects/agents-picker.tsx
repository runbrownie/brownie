import type { AgentSummary } from "@brownie/shared";
import { useQuery } from "@tanstack/react-query";
import { CircleAlert } from "lucide-react";
import { type ReactElement, useCallback, useMemo } from "react";
import { AgentChip } from "@/components/agent-chip";
import { Elapsed } from "@/components/elapsed";
import type { ComboOption } from "@/components/ui/combobox";
import { Spinner } from "@/components/ui/spinner";
import { visibleControls } from "@/components/untrusted-text";
import { FullAccessBadge, unsandboxed } from "@/features/agents/sandbox-risk";
import type { AddSlot } from "@/features/config/config-list";
import { PickAddMany, pickEmpty } from "@/features/config/pick-add";
import { agentsListQueryOptions } from "@/features/session/api";

/** An agent a project can have. `host`: it runs on a Host runner. */
export type Assignable = { ref: string; handle: string; displayName: string; host: boolean };

// A stable select: it runs once per fetched list, and a status frame changes nothing in its result.
const assignable = (agents: AgentSummary[]): Assignable[] =>
  agents
    .filter((a) => a.kind === "persistent" && !a.chiefOfStaff && !a.archivedAt && !a.terminatedAt)
    .map((a) => ({
      ref: a.ref,
      handle: a.handle,
      displayName: a.displayName,
      host: unsandboxed(a.runner),
    }))
    .sort((a, b) => a.displayName.localeCompare(b.displayName) || a.handle.localeCompare(b.handle));

const NOBODY: Assignable[] = [];
const NO_ADDS: ReadonlyMap<string, string> = new Map();
const NO_FAILURES: ReadonlyMap<string, string> = new Map();

/** The live persistent agents by name, without Chiefs of Staff, who can open every project. */
export function useAssignable() {
  const { data, isPending, isError } = useQuery({
    ...agentsListQueryOptions("exclude"),
    select: assignable,
  });
  return { agents: data ?? NOBODY, isPending, isError };
}

/** A change that takes this long shows its time (DESIGN.md, Long operations). */
export const SHOW_TIME_MS = 10_000;
const failureId = (ref: string) => `add-failed-${ref}`;

/** Picks agents for a project, one after another: its popover stays open. */
export function AgentsPicker({
  picked,
  adding = NO_ADDS,
  failed = NO_FAILURES,
  onPick,
  said,
  onOpenChange,
  label,
  trigger,
}: {
  picked: readonly string[];
  /** Picked, and the server hasn't answered yet: since when (ISO), by ref. */
  adding?: ReadonlyMap<string, string>;
  /** By ref: why the server didn't add it. Picking it again is another try. */
  failed?: ReadonlyMap<string, string>;
  onPick(ref: string): void;
  /** What came of the last pick, where picking alone adds nothing yet (`PickAddMany`). */
  said?: string;
  onOpenChange?: (open: boolean) => void;
  label: string;
  trigger: ReactElement;
}) {
  const { agents, isPending, isError } = useAssignable();
  const options = useMemo(
    () =>
      agents.map(
        (a): ComboOption => ({
          value: a.ref,
          label: visibleControls(a.displayName || a.handle),
          keywords: [a.handle],
          disabled: adding.has(a.ref),
          ...(failed.has(a.ref) ? { describedBy: failureId(a.ref) } : {}),
        }),
      ),
    [agents, adding, failed],
  );
  const hosts = useMemo(() => new Set(agents.filter((a) => a.host).map((a) => a.ref)), [agents]);
  const renderOption = useCallback(
    (o: ComboOption) => {
      const why = failed.get(o.value);
      const since = adding.get(o.value);
      return (
        <span className="grid min-w-0 gap-0.5">
          <span className="flex min-w-0 items-center gap-2">
            <span className="flex min-w-0 flex-1">
              <AgentChip agentRef={o.value} badge showHandle />
            </span>
            {since !== undefined && (
              <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                <Spinner size="text" />
                Adding…
                <Elapsed since={since} hideUnderMs={SHOW_TIME_MS} />
              </span>
            )}
          </span>
          {hosts.has(o.value) && <FullAccessBadge />}
          {why !== undefined && (
            <span
              id={failureId(o.value)}
              className="flex items-start gap-1.5 text-xs whitespace-normal text-destructive"
            >
              <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
              <span className="min-w-0 [overflow-wrap:anywhere]">{visibleControls(why)}</span>
            </span>
          )}
        </span>
      );
    },
    [adding, failed, hosts],
  );
  const slot: AddSlot = {
    id: "",
    invalid: false,
    add: (ref) => onPick(ref),
    reveal: () => {},
    remove: () => {},
  };
  const allPicked = agents.every((a) => picked.includes(a.ref));
  return (
    <PickAddMany
      slot={slot}
      label={label}
      options={options}
      emptyText={pickEmpty(
        { isPending, isError },
        allPicked ? "No agents to add." : "No agent matches.",
      )}
      noMatchesText="No agent matches."
      renderOption={renderOption}
      picked={picked}
      {...(said === undefined ? {} : { said })}
      onOpenChange={onOpenChange}
      trigger={trigger}
    />
  );
}
