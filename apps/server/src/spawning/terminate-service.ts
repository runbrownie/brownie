import { type Db, schema } from "@brownie/db";
import { mentionOf, unknownRefError } from "@brownie/shared/mentions";
import { eq } from "drizzle-orm";
import type { RuntimeLog } from "../agents/agent-runtime.ts";
import type { EventStore, PendingRow } from "../agents/event-store.ts";
import type { AgentRuntimes } from "../agents/runtimes.ts";
import { type AclSync, orgChangeJobs } from "../drive/acl-sync.ts";
import { ApiError } from "../errors.ts";
import type { FormService } from "../forms/form-service.ts";
import type { InboxStore } from "../inbox/inbox-store.ts";
import type { TerminatePort } from "../mcp/tools/terminate-agent.ts";
import type { Router } from "../messaging/router.ts";
import type { PublishPrincipal } from "../principals/principal-events.ts";
import { type Principal, principalById } from "../principals/principal-store.ts";
import { viewerOfAgent } from "../principals/viewer.ts";

const { agents } = schema;

/**
 * Termination (S7 §8): the one path for `terminate_agent` (`by` = the spawner), the UI route (`by` = the human)
 * and the reaper (`by` = null, Brownie). Latch first, then one transaction, so nothing can write to or start the agent
 * between the commit and the latch.
 */
export class TerminateService implements TerminatePort {
  constructor(
    private readonly d: {
      db: Db;
      store: EventStore;
      runtimes: AgentRuntimes;
      router: Pick<Router, "snapshot" | "persistPeerEvents" | "handOffRows">;
      log: RuntimeLog;
      /** Tells the browsers the agent is terminated, once the transaction has committed. */
      publishPrincipal: PublishPrincipal;
      /** Chief of Staff spec §9.7: terminating withdraws the agent's open form requests in its transaction. */
      forms?: Pick<FormService, "withdrawFor">;
      /** A held loop's notice leaves the Inbox when its agent ends: clients refetch. */
      inbox?: Pick<InboxStore, "changedForHoldsOf">;
      /** Runners spec §7.3: a terminated agent keeps no drive entry (its folder, its reports' folders, /shared). */
      acl?: Pick<AclSync, "attempt">;
    },
  ) {}

  /**
   * `terminate_agent` (spec §7.3): only the caller's own spawned agents; anything else reads the same. A failure is one
   * sentence that says what to do.
   */
  async terminateChild(
    callerId: string,
    targetArg: string,
  ): Promise<
    { ok: true; handle: string; mention: string; warning?: string } | { ok: false; message: string }
  > {
    // As the caller sees it (vis §4.2): a Chief of Staff it can't see is not found.
    const found = await this.d.store.agentByArg(
      targetArg,
      await viewerOfAgent(this.d.db, callerId),
    );
    if (found.kind === "unknown_ref") return { ok: false, message: unknownRefError(found.ref) };
    const a = found.kind === "agent" ? found.row : undefined;
    if (a?.kind !== "ephemeral" || a.reportsTo !== callerId)
      return {
        ok: false,
        message: `@${found.kind === "agent" ? found.handle : found.name} isn't an agent you spawned.`,
      };
    try {
      const caller = await principalById(this.d.db, callerId);
      if (!caller) throw new Error(`caller ${callerId} is not a principal`);
      await this.terminate(a.id, caller);
    } catch (err) {
      this.d.log.error({ err, agent: a.handle }, "terminating a spawned agent failed");
      return { ok: false, message: `@${a.handle} couldn't be terminated; try again.` };
    }
    return {
      ok: true,
      handle: a.handle,
      mention: await this.d.store.agentMention(a.id),
      ...(found.kind === "agent" && found.warning ? { warning: found.warning } : {}),
    };
  }

  /**
   * Spec §8 steps 1–3: the provisional latch (unless the caller latched it already, inside the agent's job), one
   * transaction under the lock order of §5.7, the committed latch, the peer rows' hand-off, then the stop job in the
   * background. Resolves once the transaction has committed and the latch is set; a terminated agent is a no-op.
   */
  async terminate(
    agentId: string,
    by: Pick<Principal, "id" | "kind" | "ref" | "handle"> | null,
    o: { latched?: boolean } = {},
  ): Promise<{ status: "terminated" }> {
    // These guards run before the provisional latch and its unmark-on-failure try below, on purpose: nothing is latched
    // yet. A caller that latched already (`latched: true`) owns its own unmark if one of them throws (a new latched caller
    // must not rely on terminate() to unmark for it).
    const rt = await this.d.runtimes.load(agentId);
    if (!rt) throw new ApiError(404, "agent_not_found", "No such agent");
    if (rt.agent.kind !== "ephemeral")
      throw new ApiError(409, "not_ephemeral", "Only spawned agents can be terminated.");
    if (!o.latched) rt.markTerminated({ committed: false });
    // The terminator as the `terminated` event and the peer notices write it: a mention, or `@brownie` for the TTL.
    const terminator = by ? mentionOf(by.ref) : "@brownie";
    let peerRows: PendingRow[] = [];
    let rejectedFor: string[] = [];
    let already: boolean;
    try {
      already = await this.d.db.transaction(async (tx) => {
        // Lock order (§5.7): the spawner's row, then the child's, both FOR NO KEY UPDATE (never FOR UPDATE: message and
        // event inserts take KEY SHARE on them); agent rows before any message row.
        const spawnerId = rt.agent.reportsTo;
        const [spawner] = spawnerId
          ? await tx
              .select({ id: agents.id })
              .from(agents)
              .where(eq(agents.id, spawnerId))
              .for("no key update")
          : [];
        const [row] = await tx
          .select({ terminatedAt: agents.terminatedAt })
          .from(agents)
          .where(eq(agents.id, agentId))
          .for("no key update");
        if (!row) throw new ApiError(404, "agent_not_found", "No such agent");
        if (row.terminatedAt) return true;
        // The neighborhood before the change, read in the transaction (a stale pool read could miss a sibling).
        const before = await this.d.router.snapshot(tx, agentId);
        rejectedFor = await this.d.store.terminateRows(tx, agentId, by?.id ?? null);
        // Spec §9.7 (U3): its open form requests are withdrawn, after the agent row locks (agents before requests).
        await this.d.forms?.withdrawFor(tx, agentId, by?.id ?? null);
        await this.d.inbox?.changedForHoldsOf(tx, agentId);
        // The spawner gets no row about its own act (§9.1): it has the tool result.
        peerRows = await this.d.router.persistPeerEvents(
          tx,
          agentId,
          { kind: "left", reason: "terminated", by: terminator },
          before,
          { excludeManager: spawner !== undefined && by?.id === spawner.id },
        );
        return false;
      });
    } catch (err) {
      // §8 step 2 on failure: what arrived during the window is delivered normally.
      rt.unmarkTerminated();
      throw err;
    }
    rt.markTerminated({ committed: true });
    rt.chatChanged(rejectedFor);
    if (already) return { status: "terminated" };
    // Not awaited: a drive that doesn't answer never holds up the stop. What fails is retried.
    void this.d.acl?.attempt(orgChangeJobs(agentId, { reports: true, shared: true }));
    // Nor is this: the frame carries the avatar, which is read from the drive. It never rejects.
    void this.d.publishPrincipal(agentId);
    // A row whose insert committed after the transaction's reject-pending update (its sender read the agent live, and
    // READ COMMITTED doesn't show the transaction that row) is pending still: reject it now. Any later hand-off finds
    // the committed latch, which rejects it.
    rt.chatChanged(
      await this.d.store.rejectPending(agentId).catch((err: unknown) => {
        this.d.log.error(
          { err, agent: rt.agent.handle },
          "rejecting late rows to a terminated agent failed",
        );
        return [];
      }),
    );
    this.d.router.handOffRows(peerRows);
    // §8 step 3: the stop and the container removal continue in the background; the status frame reports their end.
    void rt
      .terminateStop(terminator)
      .catch((err: unknown) =>
        this.d.log.error({ err, agent: rt.agent.handle }, "stopping a terminated agent failed"),
      );
    return { status: "terminated" };
  }
}
