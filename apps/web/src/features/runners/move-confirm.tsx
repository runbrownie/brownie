import type { AgentSummary, RunnerView } from "@brownie/shared";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { MOVE_COPY } from "./messages";
import { NoBreakHyphens } from "./runner-notice";

/** A saved runner change: the agent, the runner it leaves and the one it goes to, and what goes with it. */
/** Where a move goes: a listed runner, or only its name when the list can't be read. */
export type MoveTarget = Pick<RunnerView, "name" | "label">;

/** A runner change that can't be named: the runner list can't be read and the draft or the agent names no runner. */
export const UNRESOLVED_MOVE = "unresolved";

export type Move = {
  handle: string;
  from: RunnerView;
  to: MoveTarget;
  /** The agent's browser setting is on: the move deletes its profile, so it is signed out (CPO clarification 37). */
  browserOn: boolean;
  /** Its live spawned agents (and its sessions'), which move with it (runners spec §6.6). */
  spawned: number;
};

/**
 * The live spawned agents that move with an agent (runners spec §6.6): its own and its sessions', from the live agents
 * list (it holds no archived or terminated agent).
 */
export function liveSpawnedOf(list: readonly AgentSummary[], ref: string): number {
  const owners = new Set([ref]);
  for (const a of list) if (a.kind === "session" && a.session?.parentRef === ref) owners.add(a.ref);
  return list.filter(
    (a) => a.kind === "ephemeral" && a.reportsTo.kind === "agent" && owners.has(a.reportsTo.ref),
  ).length;
}

/**
 * The move confirm (runners spec §6.6, design E2): shown by Save, after the risk acknowledgement, when the move deletes
 * a home or a browser profile. `move` stays set while it closes, so its text doesn't change on the way out.
 */
export function MoveConfirm({
  move,
  open,
  onOpenChange,
  onConfirm,
}: {
  move: Move | null;
  open: boolean;
  onOpenChange(open: boolean): void;
  onConfirm(): Promise<void>;
}) {
  if (!move) return null;
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={MOVE_COPY.title(move.handle, move.to.label)}
      body={<NoBreakHyphens>{MOVE_COPY.body(move.from, move.browserOn)}</NoBreakHyphens>}
      detail={
        <p className="text-[0.8125rem] leading-[1.125rem] text-muted-foreground">
          {MOVE_COPY.kept(move.spawned)}
        </p>
      }
      confirmLabel={MOVE_COPY.confirm(move.handle)}
      pendingLabel={MOVE_COPY.pending}
      onConfirm={onConfirm}
    />
  );
}
