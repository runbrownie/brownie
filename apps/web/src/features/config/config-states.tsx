import type { AgentConfigResponse, AgentSummary, ReportsTo } from "@brownie/shared";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArchiveRestore, ChevronRight } from "lucide-react";
import { useId, useState } from "react";
import { AttributedSender } from "@/components/attributed-sender";
import { Button } from "@/components/ui/button";
import { restartAgentNow, restoreAgent, useRestartPending } from "@/features/agents/lifecycle";
import { useRestartHold } from "@/features/agents/restart-hold";
import { useOwnerLabel, usePrincipal } from "@/features/principals/use-principal";
import { isOwnerLabel } from "@/features/principals/who-text";
import { instantOnKeyboard } from "@/features/session/quiet-line";
import { cn } from "@/lib/utils";
import {
  CONFIG_PAGE_COPY,
  CONFIG_PAGE_MSG,
  handleRestoredLine,
  renamedLine,
  SPAWNED_LINE,
  terminatedLine,
  undoRenameLabel,
} from "./messages";

export const LINK =
  "text-foreground underline underline-offset-4 decoration-muted-foreground hover:decoration-ring";

/** The status region's rename line after a save that renamed the agent (spec §13.3a), with its Undo. */
export type RenameStatus = {
  from: string;
  to: string;
  /** Undo is in flight. */
  pending: boolean;
  /** Undo's failure ("Handle taken."), shown on the line. */
  error?: string;
};

/**
 * The status region under the header (spec §13.3, §13.3a), in the note-slot style: one polite live region holding the
 * rename line ("@dev is now @builder · Undo") after a save that renamed the agent, then the restart state:
 * "Restarting when idle." after a Brownie write (passive), "Changes apply at next start" with Restart after a hand
 * edit on the host. After a successful Undo it reads "Handle is @dev again.". An archived agent's page reads "Unarchive
 * to change it" there, with Unarchive (spec §13.3a). The region is always mounted and changes only with its lines, so
 * each is announced once. Restart, Unarchive and "What changed" are its siblings, never inside. `reserve` (an editable
 * page): the row keeps its height while empty, so a line appearing never pushes the form down; a read-only page's row
 * hides while empty.
 */
export function ConfigStatusLine({
  agent,
  status,
  changes,
  rename,
  restored,
  onUndo,
  archived,
  reserve,
}: {
  agent: Pick<AgentSummary, "ref" | "handle" | "takeover">;
  status: AgentConfigResponse["status"];
  changes: readonly string[];
  rename?: RenameStatus | null;
  /** The handle a successful Undo put back. */
  restored?: string | null;
  onUndo?: () => void;
  archived?: boolean;
  reserve?: boolean;
}) {
  // Unarchive's failure, on its own line in the region.
  const [unarchiveError, setUnarchiveError] = useState<string>();
  const restartLine =
    status === "restarting"
      ? CONFIG_PAGE_MSG.restartingWhenIdle
      : status === "next_start"
        ? CONFIG_PAGE_COPY.nextStart
        : null;
  return (
    // The region is always a child, so `empty:` never matches: unless reserved, the row hides while the region is empty.
    <div
      data-slot="config-status-row"
      data-reserved={reserve || undefined}
      className={cn(
        "flex flex-wrap items-center gap-x-2",
        // One reserved text line (18px); the page's 24px gap becomes 12px below it. Its xs buttons (24px) pull in by
        // 3px a side, so a line with a button never grows the row.
        reserve && "-mb-3 min-h-[1.125rem] [&_[data-slot=button]]:-my-[3px]",
        !reserve && "has-[[data-slot=config-status]:empty]:hidden",
      )}
    >
      <div
        role="status"
        data-slot="config-status"
        className="grid gap-1 text-[0.8125rem] leading-[1.125rem] text-muted-foreground"
      >
        {archived ? <p className="text-foreground">{CONFIG_PAGE_COPY.unarchiveToChange}</p> : null}
        {archived && unarchiveError ? <p className="text-destructive">{unarchiveError}</p> : null}
        {rename ? <RenameLine rename={rename} onUndo={onUndo} /> : null}
        {restored && !rename ? <p>{handleRestoredLine(restored)}</p> : null}
        {restartLine ? <p>{restartLine}</p> : null}
      </div>
      {archived ? <UnarchiveButton agent={agent} onError={setUnarchiveError} /> : null}
      {status === "next_start" ? <RestartButton agent={agent} /> : null}
      {status && changes.length > 0 ? <WhatChanged changes={changes} /> : null}
    </div>
  );
}

/** "@dev is now @builder · Undo", and Undo's failure after it. */
function RenameLine({ rename, onUndo }: { rename: RenameStatus; onUndo?: () => void }) {
  return (
    <p
      data-slot="rename-line"
      className="flex flex-wrap items-center gap-x-1 [overflow-wrap:anywhere]"
    >
      <span className="text-foreground">{renamedLine(rename.from, rename.to)}</span>
      <span aria-hidden="true">·</span>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        className="-my-[3px] text-[0.8125rem] font-normal text-foreground"
        aria-label={undoRenameLabel(rename.to)}
        aria-disabled={rename.pending || undefined}
        onClick={() => {
          if (!rename.pending) onUndo?.();
        }}
      >
        {CONFIG_PAGE_COPY.undo}
      </Button>
      {rename.error ? <span className="text-destructive">{rename.error}</span> : null}
    </p>
  );
}

/** "▸ What changed": a disclosure whose list takes the row below the status line. Closed by default. */
function WhatChanged({ changes }: { changes: readonly string[] }) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        aria-expanded={open}
        aria-controls={listId}
        onClick={(e) => {
          instantOnKeyboard(e);
          setOpen((o) => !o);
        }}
      >
        <ChevronRight
          aria-hidden="true"
          data-open={open || undefined}
          className="size-3.5 text-muted-foreground transition-transform duration-150 ease-(--ease-out) data-open:rotate-90 motion-reduce:transition-none"
        />
        {CONFIG_PAGE_COPY.whatChanged}
      </Button>
      <ul
        id={listId}
        hidden={!open}
        className="basis-full border-l border-border pl-3 text-[0.8125rem] leading-[1.125rem] text-muted-foreground [overflow-wrap:anywhere]"
      >
        {changes.map((c) => (
          <li key={c}>{c}</li>
        ))}
      </ul>
    </>
  );
}

/** The status line's Restart: the agent's Restart now (its latch, lost-work confirm and toast). */
function RestartButton({ agent }: { agent: Pick<AgentSummary, "ref" | "handle" | "takeover"> }) {
  const qc = useQueryClient();
  const pending = useRestartPending(agent.ref);
  // A taken-over agent's restart is refused until the browser is handed back: held, the reason described.
  const hold = useRestartHold(agent);
  const reasonId = useId();
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        aria-disabled={pending || hold !== undefined || undefined}
        aria-describedby={hold ? reasonId : undefined}
        onClick={() => {
          if (!pending && !hold) void restartAgentNow(agent, qc);
        }}
      >
        {pending ? CONFIG_PAGE_COPY.restarting : CONFIG_PAGE_COPY.restart}
      </Button>
      {hold && (
        <span id={reasonId} className="sr-only">
          {hold}
        </span>
      )}
    </>
  );
}

/**
 * The status line's Unarchive: the agent's restore, inline (no toast, this page shows the outcome). Success refetches
 * the agent, and the page turns editable; a failure goes to `onError`.
 */
function UnarchiveButton({
  agent,
  onError,
}: {
  agent: Pick<AgentSummary, "ref" | "handle">;
  onError: (text: string | undefined) => void;
}) {
  const qc = useQueryClient();
  const [pending, setPending] = useState(false);
  return (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      data-slot="unarchive"
      className="text-[0.8125rem] font-normal"
      aria-disabled={pending || undefined}
      onClick={async () => {
        if (pending) return;
        setPending(true);
        onError(undefined);
        const failed = await restoreAgent(agent, qc, { inline: true });
        setPending(false);
        onError(failed);
      }}
    >
      <ArchiveRestore aria-hidden="true" />
      {pending ? CONFIG_PAGE_COPY.unarchiving : CONFIG_PAGE_COPY.unarchive}
    </Button>
  );
}

/**
 * A spawned agent's read-only line (spec §13.3a): "Spawned by @cto from profile designer. Its settings are fixed." The
 * spawner is named by its ref through the principals lookup, so a renamed or terminated spawner reads as it is now.
 */
export function SpawnedNote({ spawner, profile }: { spawner: ReportsTo; profile: string | null }) {
  const found = usePrincipal(spawner.ref).principal;
  const ownerLabel = useOwnerLabel(spawner.ref);
  const handle = found?.handle ?? spawner.handle;
  // A Chief of Staff the viewer can't see spawned it: its owner label, never a link to its chat (vis §5.1).
  const hidden = !found && (ownerLabel !== undefined || isOwnerLabel(spawner));
  return (
    <p className="text-sm leading-5 [overflow-wrap:anywhere]">
      {SPAWNED_LINE.lead}{" "}
      {hidden ? (
        <AttributedSender
          principalRef={spawner.ref}
          ownerLabel={ownerLabel ?? spawner.handle}
          size="inline"
        />
      ) : (
        <Link to="/agents/$ref/chat" params={{ ref: spawner.ref }} className={LINK}>
          @{handle}
        </Link>
      )}
      {profile ? SPAWNED_LINE.fromProfile(profile) : "."} {SPAWNED_LINE.fixed}
    </p>
  );
}

/** A terminated agent's page (spec §13.3a): no form and no tabs, only the line and a link to the session, which stays. */
export function TerminatedNote({ agentRef, handle }: { agentRef: string; handle: string }) {
  return (
    <p className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm leading-5 [overflow-wrap:anywhere]">
      <span>{terminatedLine(handle)}</span>
      <Link to="/agents/$ref/session" params={{ ref: agentRef }} className={LINK}>
        {CONFIG_PAGE_COPY.openSession}
      </Link>
    </p>
  );
}
