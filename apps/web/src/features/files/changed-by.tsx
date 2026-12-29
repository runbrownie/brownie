import type { ChangedBy as By } from "@brownie/shared";
import type { ReactNode } from "react";
import { AgentChip } from "@/components/agent-chip";
import { AttributedSender } from "@/components/attributed-sender";
import { visibleControls } from "@/components/untrusted-text";
import { useOwnerLabel, usePrincipal } from "@/features/principals/use-principal";
import { deletedName } from "@/features/sessions/copy";
import { DeletedName } from "@/features/sessions/deleted-name";

const NAMED = { brownie: "Brownie", unknown: "Unknown" } as const;

/** A person, an agent, "Or's Chief of Staff", "Brownie" or "Unknown". */
export function ChangedBy({ by }: { by: By }): ReactNode {
  return typeof by === "string" ? NAMED[by] : <Principal principalRef={by.ref} />;
}

function Principal({ principalRef }: { principalRef: string }) {
  const { principal, status } = usePrincipal(principalRef);
  const ownerLabel = useOwnerLabel(principalRef);
  if (principal?.kind === "human") {
    const name = visibleControls(principal.name);
    if (principal.deleted) return <DeletedName name={name} />;
    return (
      <span dir="auto" className="min-w-0 [overflow-wrap:anywhere]">
        {name}
      </span>
    );
  }
  if (principal)
    return (
      <>
        <AgentChip agentRef={principalRef} inline handleInTooltip />
        <span className="sr-only">@{principal.handle}</span>
      </>
    );
  if (ownerLabel !== undefined)
    return (
      <AttributedSender
        principalRef={principalRef}
        ownerLabel={visibleControls(ownerLabel)}
        size="sender"
      />
    );
  // Until it is known, it may be a person: nothing is drawn as an agent.
  return status === "unknown" ? NAMED.unknown : "…";
}

/** The same in a sentence: a person's name, an agent's `@handle`, after its name if `named`. "…" while it isn't known
 *  yet. */
export function useChangedByName(by: By | undefined, named = false): string {
  const ref = by === undefined || typeof by === "string" ? "" : by.ref;
  const { principal, status } = usePrincipal(ref);
  const ownerLabel = useOwnerLabel(ref);
  if (by === undefined) return "…";
  if (typeof by === "string") return NAMED[by];
  if (principal?.deleted) return deletedName(visibleControls(principal.name));
  if (principal?.kind === "human") return visibleControls(principal.name);
  if (principal) return `${named ? `${visibleControls(principal.name)} ` : ""}@${principal.handle}`;
  if (ownerLabel !== undefined) return visibleControls(ownerLabel);
  return status === "unknown" ? NAMED.unknown : "…";
}
