import { randomUUID } from "node:crypto";
import { type AgentRow, type Db, schema } from "@brownie/db";
import {
  type Actor,
  type AgentConfigFile,
  type AgentSummary,
  type AgentYaml,
  actorMention,
  actsAsHuman,
  agentPolicyIssues,
  CHIEF_LOCKS,
  type ConfigSnapshot,
  type CreateAgentBody,
  chiefBuiltIn,
  HARNESS_FIXED,
  HARNESS_NOT_INSTALLED,
  type HarnessId,
  handleSchema,
  type IdentityChanges,
  KIT_LOCAL_REFUSAL,
  type ProfileIssue,
  type ReportsTo,
  type SessionEndedHow,
  type SessionList,
  type SessionListQuery,
  type SessionRow,
  touchesUnsandboxed,
  treeOrder,
} from "@brownie/shared";
import { agentMentionOf, unknownRefError } from "@brownie/shared/mentions";
import { and, count, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { OrgAction, OrgActionsPort } from "../chief-of-staff/org-actions.ts";
import { owningUserId } from "../credentials/google-owner.ts";
import { withDeadlockRetry } from "../db-errors.ts";
import { type AclSync, orgChangeJobs } from "../drive/acl-sync.ts";
import type { Workspace } from "../drive/workspace.ts";
import { ApiError, FieldError } from "../errors.ts";
import { FIELD_MSG, noImageMessage } from "../field-messages.ts";
import type { FormService } from "../forms/form-service.ts";
import { effortLookupFor } from "../harnesses/efforts.ts";
import type { HarnessRegistry } from "../harnesses/types.ts";
import type { InboxStore } from "../inbox/inbox-store.ts";
import type { KitIndex } from "../kits/kit-index.ts";
import { liveAgent } from "../messaging/neighborhood.ts";
import type { SessionRestorer } from "../messaging/peer-body.ts";
import type { PeerChange, Router } from "../messaging/router.ts";
import { ownerLabel } from "../principals/owner-label.ts";
import { resolveAgentArg, resolveArg } from "../principals/principal-args.ts";
import type { PublishPrincipal } from "../principals/principal-events.ts";
import {
  agentRowByRef,
  createPrincipal,
  HandleTakenError,
  isHandleTaken,
  mentionOfPrincipal,
  type Principal,
  principalById,
  principalsByHandles,
  principalsByIds,
} from "../principals/principal-store.ts";
import { resolveField } from "../principals/principal-text.ts";
import { SYSTEM, type Viewer, viewerOfActor, visibleAgents } from "../principals/viewer.ts";
import type { ProfileIndex } from "../profiles/profile-index.ts";
import { type RunnerRegistry, resolveRunnerAtCreate, UNKNOWN_RUNNER } from "../runners/registry.ts";
import { runnerView } from "../runners/view.ts";
import { afterStartOver } from "../sessions/conversation-window.ts";
import { firstLine } from "../sessions/first-line.ts";
import { firstMessagesOf } from "../sessions/first-message.ts";
import { sessionDisplayName } from "../sessions/handle.ts";
import { moveToParent } from "../sessions/redirect.ts";
import { WORKSPACE_GRACE_MS } from "../spawning/lifecycle.ts";
import { WorkspaceError } from "../workspace/errors.ts";
import type { KeyedMutex } from "../workspace/lock.ts";
import {
  type AgentRuntime,
  type ArchiveStopLimit,
  archiveStopLimit,
  type RuntimeLog,
} from "./agent-runtime.ts";
import type { ConfigChanges } from "./config-changes.ts";
import { configRefs } from "./config-service.ts";
import type { AgentConfigStore } from "./config-store.ts";
import { localRefusalFor, validateConfigWrite } from "./config-validate.ts";
import { chiefLocked, OrgRefusedError } from "./errors.ts";
import type { EventBus } from "./event-bus.ts";
import type { Exec, Tx } from "./event-store.ts";
import { notices } from "./notices.ts";
import type { PolicyInputs } from "./policy-inputs.ts";
import { agentYamlText, copyFiles, NO_PROFILE_COPY, readProfileCopy } from "./profile-copy.ts";
import type { AgentRuntimes } from "./runtimes.ts";
import { ownerRef } from "./workspace-owner.ts";

/**
 * What `planUpdate` validated: `write` runs in the caller's transaction (which holds the row lock, see `writePlan`),
 * `after` once it commits. `after` returns the refreshed summary and the restarts it asked for: `self` for the agent,
 * `reports` the number of its live direct reports.
 */
export type UpdatePlan = {
  row: AgentRow;
  write(tx: Tx): Promise<void>;
  /**
   * `files`: the saved files' restart check (spec §13.3a), carried by the agent's own restart request so the restart
   * lists the file lines even when it begins at once (an idle agent). `restart.filesChecked` says it was made.
   */
  after(opts?: { files?: () => Promise<ConfigSnapshot | undefined> }): Promise<{
    agent: AgentSummary;
    restart: { self: boolean; reports: number; filesChecked?: boolean };
  }>;
};

/** A subject with no neighbours to leave behind (a join reads the neighbourhood after the change). */
const noPeers = { managerId: null, peerIds: [] };

/** The principals a set of rows name as their manager or terminator, by id. */
type Managers = Map<string, Principal & { hidden?: true }>;

/** The row's manager as the DTO says it (a spawned agent's is its spawner). */
function reportsToOf(r: AgentRow, m: Managers): ReportsTo {
  const p = m.get(r.reportsTo);
  // The FK makes a miss impossible.
  if (!p) throw new Error(`agent ${r.id} reports to unknown principal ${r.reportsTo}`);
  return { kind: p.kind, ref: p.ref, handle: p.handle };
}

/** The agent's own principal (its ref and handle); the FK makes a miss impossible. */
function principalOf(r: AgentRow, m: Managers): Principal {
  const p = m.get(r.id);
  if (!p) throw new Error(`agent ${r.id} has no principal`);
  return p;
}

/** A resolved manager: an active persistent agent, or an enabled user. */
type Manager =
  | { kind: "agent"; row: AgentRow; ref: string; handle: string }
  | { kind: "human"; id: string; ref: string; handle: string; name: string };

export const chiefExists = () =>
  new ApiError(409, "chief_of_staff_exists", "You already have a Chief of Staff.");

/**
 * What makes a create a Chief of Staff's: its owner (the signed-in human), its derived id and the welcome it greets the
 * owner with (a delivered message from it to the owner, written in the create's transaction).
 */
export type ChiefCreate = { userId: string; id: string; welcome: string };

const handleTaken = () => new FieldError("handle", FIELD_MSG.handleTaken, "handle_taken");

/** Spec §7.1: create found no credential to pick (exact copy); `names` are Brownie's credentials. */
export const NO_CREDENTIAL = (names: string[]): string => {
  const sorted = [...names].sort();
  return sorted.length === 0
    ? "Add a credential in Settings → Credentials first."
    : `Pick a credential: there are ${sorted.length} (${sorted.join(", ")}).`;
};

const unique = (xs: string[]) => [...new Set(xs)];

const configInvalid = (issues: ProfileIssue[]) =>
  new ApiError(400, "config_invalid", "The configuration has errors.", { issues });

/**
 * Who a create's files are validated as by `validateConfigWrite`: the files are the profile's, which a human wrote. An
 * agent actor is then judged by the policy on what it changed from that copy (`createLocked`).
 */
const PROFILE_AUTHOR: Actor = { kind: "human", ref: "", handle: "" };

const strs = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

/** A materialize failure as the API's: the profile's folders didn't pass the workspace checks. */
function materializeFailure(err: unknown, actor: Actor): unknown {
  if (!(err instanceof WorkspaceError)) return err;
  // The workspace messages name host paths; no org tool result may (spec AC 6), so an agent gets a path-free sentence.
  return new ApiError(
    409,
    "profile_invalid",
    actor.kind === "agent"
      ? "The profile can't be used to set up this agent; ask a human."
      : err.message,
  );
}

/** Who archives (B3 §8.1): an actor with its principal id, or null for Brownie (Q113: `archived_by` null). */
type Archiver = { actor: Actor; principalId: string | null } | null;

/** One row of the sessions list query, as the database returns it. */
type SessionRecord = {
  id: string;
  ref: string;
  handle: string;
  sort_key: string;
  session_name: string | null;
  started_from: string | null;
  was_main_until: Date | string | null;
  archived_at: Date | string | null;
  last_activity_at: Date | string;
  error_kind: string | null;
  was_main: boolean;
  starter_kind: string | null;
  starter_ref: string | null;
  starter_handle: string | null;
  starter_name: string | null;
  first_body: string | null;
  latest_body: string | null;
  latest_at: Date | string | null;
  name_repeats: boolean;
};

const SORT_KEY = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/;
const encodeSessionCursor = (c: [string, string]) =>
  Buffer.from(JSON.stringify(c)).toString("base64url");
/** The cursor is base64 JSON of `[sortKey, id]`; anything else is a 400. */
function decodeSessionCursor(raw: string): [string, string] {
  try {
    const c: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (
      Array.isArray(c) &&
      c.length === 2 &&
      typeof c[0] === "string" &&
      SORT_KEY.test(c[0]) &&
      typeof c[1] === "string"
    )
      return [c[0], c[1]];
  } catch {}
  throw new ApiError(400, "bad_cursor", "That cursor isn't valid.");
}

/** Who ended a session, as its `session_ended` row's audience and wording need it (spec §10, Q79). */
export type SessionEnder = { kind: "human" | "agent"; id: string };

const endedActor = (by: NonNullable<Archiver>): SessionEnder | null =>
  by.principalId ? { kind: by.actor.kind, id: by.principalId } : null;

/**
 * B3 §8.1: what a session's archive does beyond its own row, from services built after this one: its spawned agents
 * terminated (Brownie as the actor, §8.4), its open tasks handed to the parent (Q69, Q114) and the `session_ended`
 * row in the parent's Chat (Q79). `by` null is Brownie.
 */
export type SessionEnding = {
  terminate(agentId: string): Promise<void>;
  reassignTasks(sessionAgentId: string, parentId: string): Promise<void>;
  recordEnded(sessionAgentId: string, parentId: string, by: SessionEnder | null): Promise<void>;
  /**
   * The rows an end moved to the parent, handed to its runtime as a new row is (a hibernated parent is woken). Each
   * carries its sender's kind: a person's row wakes the parent as a person's message does.
   */
  handOffMoved(moved: { id: string; sender: "human" | "agent" }[]): Promise<void>;
  /** B3 §8.2: the `session_restored` row in the parent's Chat, to the same audience as `recordEnded` (Q79). */
  recordRestored(sessionAgentId: string, parentId: string, by: SessionEnder): Promise<void>;
};

/** S7 §9.3: a spawner's live spawned agents block its archive; terminate them, don't move them. */
function spawnedMessage(spawner: string, handles: string[]): string {
  return `@${spawner} has live spawned agents: ${handles.map((h) => `@${h}`).join(", ")}. Terminate them first.`;
}

function reportsMessage(handles: string[]): string {
  const mentions = handles.map((h) => `@${h}`);
  const who =
    mentions.length === 1
      ? mentions[0]
      : `${mentions.slice(0, -1).join(", ")} and ${mentions[mentions.length - 1]}`;
  return `${who} ${mentions.length === 1 ? "reports" : "report"} to this agent. Change their manager first.`;
}

/** The ended list's cap (S7 §14): the newest 200; one more row is read to know whether older ones exist. */
export const ENDED_LIST_LIMIT = 200;

/**
 * The ended agents (archived or terminated), newest end first; never a session (B3 §8.5: `endedSessionsQuery`). Its
 * WHERE and ORDER BY are `agents_ended_idx`'s predicate and expression, so it is served by that index whatever the
 * spawn history.
 */
export function endedAgentsQuery(db: Exec, viewer: Viewer) {
  const endedAt = sql`coalesce(${schema.agents.terminatedAt}, ${schema.agents.archivedAt})`;
  return db
    .select()
    .from(schema.agents)
    .where(
      and(
        sql`${schema.agents.kind} <> 'session'`,
        or(isNotNull(schema.agents.terminatedAt), isNotNull(schema.agents.archivedAt)),
        visibleAgents(viewer),
      ),
    )
    .orderBy(desc(endedAt))
    .limit(ENDED_LIST_LIMIT + 1);
}

/** S7 §14: a terminated agent's fields; the grace end only while its workspace still exists. */
function terminationFields(r: AgentRow, m: Managers) {
  if (!r.terminatedAt) return {};
  const found = r.terminatedBy ? m.get(r.terminatedBy) : undefined;
  // A terminator the viewer can't see (a Chief of Staff) reads as no actor, as a missing one does.
  const by = found?.hidden ? undefined : found;
  return {
    terminatedAt: r.terminatedAt.toISOString(),
    terminatedBy: by ? { ref: by.ref, handle: by.handle } : null,
    workspacePinned: r.workspacePinned,
    ...(r.workspaceDeletedAt
      ? { workspaceDeletedAt: r.workspaceDeletedAt.toISOString() }
      : {
          workspaceGraceEndsAt: new Date(
            r.terminatedAt.getTime() + WORKSPACE_GRACE_MS,
          ).toISOString(),
        }),
  };
}

const notArchived = () =>
  new ApiError(409, "not_archived", "Only an archived session can be deleted. Archive it first.");

/**
 * B3 §8.5: a deleted session's own rows, in the caller's transaction. The rows others hold (messages it sent, its tasks,
 * comments, schedules, its ended spawned agents) stay; a kept message's link to a deleted hold or request is cleared.
 */
async function deleteSessionRows(tx: Tx, id: string): Promise<void> {
  const { messages, loopHolds, handoffRequests, formRequests, sessionEvents, turns, inboxItems } =
    schema;
  await tx.delete(messages).where(eq(messages.toId, id));
  // Its chat messages to people stay, but their Chat with it is gone: unread, they would be an Inbox chat row (and a
  // count) that opens nothing, so they are read.
  await tx
    .update(inboxItems)
    .set({ readAt: new Date() })
    .where(
      and(
        isNull(inboxItems.readAt),
        eq(inboxItems.kind, "message"),
        inArray(
          inboxItems.messageId,
          tx
            .select({ id: messages.id })
            .from(messages)
            .where(and(eq(messages.fromId, id), eq(messages.kind, "message"))),
        ),
      ),
    );
  const holds = (
    await tx
      .select({ id: loopHolds.id })
      .from(loopHolds)
      .where(or(eq(loopHolds.agentA, id), eq(loopHolds.agentB, id)))
  ).map((h) => h.id);
  if (holds.length) {
    // Still held, they never reached anyone.
    await tx
      .delete(messages)
      .where(and(inArray(messages.loopHoldId, holds), eq(messages.state, "loop_held")));
    await tx.update(messages).set({ loopHoldId: null }).where(inArray(messages.loopHoldId, holds));
    await tx.delete(loopHolds).where(inArray(loopHolds.id, holds));
  }
  const handoffs = tx
    .select({ id: handoffRequests.id })
    .from(handoffRequests)
    .where(eq(handoffRequests.agentId, id));
  await tx
    .update(messages)
    .set({ handoffRequestId: null })
    .where(inArray(messages.handoffRequestId, handoffs));
  await tx.delete(handoffRequests).where(eq(handoffRequests.agentId, id));
  const forms = tx
    .select({ id: formRequests.id })
    .from(formRequests)
    .where(eq(formRequests.agentId, id));
  await tx
    .update(messages)
    .set({ formRequestId: null })
    .where(inArray(messages.formRequestId, forms));
  await tx.delete(formRequests).where(eq(formRequests.agentId, id));
  await tx.delete(sessionEvents).where(eq(sessionEvents.agentId, id));
  await tx.delete(turns).where(eq(turns.agentId, id));
}

export class AgentService {
  constructor(
    private readonly d: {
      db: Db;
      profiles: ProfileIndex;
      /** The kits a create's copied `kits:` must name (spec §10.2). */
      kits: Pick<KitIndex, "validNames" | "indexedValidNames" | "locallyCarried" | "indexed">;
      workspace: Workspace;
      lock: KeyedMutex;
      /** The agents' `config/` folders: create writes them, the summaries read them. */
      configs: Pick<
        AgentConfigStore,
        | "create"
        | "discard"
        | "parse"
        | "parsed"
        | "read"
        | "avatarVersion"
        | "avatar"
        | "runnerOf"
        | "harnessOf"
      >;
      runtimes: AgentRuntimes;
      log: RuntimeLog;
      /** Peer events (spec §10.2): the router snapshots the neighborhood and writes the rows. */
      router: Pick<Router, "peerEvents" | "snapshot">;
      /** Whether a named runner is sandboxed, for rule 8. */
      policy: Pick<PolicyInputs, "sandboxedOf">;
      bus: Pick<EventBus, "publishAll" | "publishToUser">;
      /** Records an org write once it has committed (spec §6.2): the `org_action` frame and a Chief of Staff's row. */
      actions?: OrgActionsPort;
      /**
       * Records a create in place of `actions` (spec §6.2): "Created agent", then the new agent's sensitive effects from
       * its resolved config (`ConfigChanges.agentCreated`).
       */
      created?: Pick<ConfigChanges, "agentCreated">;
      /** Tells the browsers a principal was created or changed; called after the change committed. */
      publishPrincipal: PublishPrincipal;
      /**
       * The live runners: a create's runner must be one of them (runners spec §6.3), and one that isn't sandboxed must
       * be on (its status).
       */
      runners: Pick<RunnerRegistry, "get" | "status">;
      /** The team's default runner (`settings.defaultRunner`), read live: a create's last seed before This machine (Docker). */
      teamDefaultRunner: () => string | undefined;
      /** Create refuses a harness the boot probe didn't find (spec §6.2). */
      harnesses: Pick<HarnessRegistry, "get" | "installed">;
      /** S9 §10.1: unarchive recomputes every schedule targeting the agent in its transaction (no catch-up). */
      scheduling?: {
        recomputeForTarget(tx: Tx, agentId: string): Promise<void>;
        changed(): void;
      };
      /** Chief of Staff spec §9.7: archiving withdraws the agent's open form requests in its transaction. */
      forms?: Pick<FormService, "withdrawFor">;
      /** A held loop's notice leaves the Inbox when its agent is archived: clients refetch. */
      inbox?: Pick<InboxStore, "changedForHoldsOf">;
      /** B3 §8.1: a session's archive beyond its own row (absent in tests that build the service alone). */
      ending?: SessionEnding;
      /** Runners spec §7.3: the drive's ACLs follow a create, an archive, an unarchive and a manager change. */
      acl?: Pick<AclSync, "attempt" | "attemptOnceStopped">;
    },
  ) {}

  /** The rows are already committed: a failure here is logged and never fails the caller's request. */
  private async peerEvents(
    id: string,
    change: PeerChange,
    before: { managerId: string | null; peerIds: string[] },
  ): Promise<void> {
    try {
      await this.d.router.peerEvents(id, change, before);
    } catch (err) {
      this.d.log.error({ err, agent: id }, "Writing peer events failed");
    }
  }

  /** Who restored a session, as its parent's note names them: an agent by mention, a person by name. */
  private async restorerOf(
    actor: Actor,
    viewer: Viewer,
    parentId: string,
  ): Promise<SessionRestorer | undefined> {
    // The parent restoring its own session has the tool result: its note names nobody, as the start note's parent case.
    if (actor.kind === "agent" && actor.id === parentId) return undefined;
    if (actor.kind === "agent") return { kind: "agent", mention: actorMention(actor) };
    if (viewer.kind !== "human") return undefined;
    const [u] = await this.d.db
      .select({ name: schema.users.name })
      .from(schema.users)
      .where(eq(schema.users.id, viewer.userId));
    return { kind: "human", name: u?.name || "a person" };
  }

  /** The `by` of a peer event (spec I7 §8.2): an agent actor's mention; a human's act is visible in the UI. */
  private byOf(actor: Actor): { by?: string } {
    return actor.kind === "agent" ? { by: actorMention(actor) } : {};
  }

  /** I7 §8.3, spec §6.2: an agent actor's org write, after the commit (`OrgActions.emit`; it never throws). */
  private async orgAction(
    actor: Actor,
    verb: Extract<
      OrgAction["verb"],
      "agent_created" | "agent_updated" | "agent_archived" | "agent_unarchived"
    >,
    subject: string,
  ): Promise<void> {
    await this.d.actions?.emit(actor, { verb, subjectKind: "agent", subject });
  }

  private snapshot(id: string, tx: Exec = this.d.db) {
    return this.d.router.snapshot(tx, id);
  }

  /**
   * `exclude`: the live agents (neither archived nor terminated), in tree order. `only`: the ended ones (archived or
   * terminated) but sessions, flat, newest end first, at most `ENDED_LIST_LIMIT` (`more` says whether older ones
   * exist), so the cost stays flat as spawn history grows (S7 §14).
   */
  async list(
    ended: "exclude" | "only",
    viewer: Viewer,
  ): Promise<{ agents: AgentSummary[]; more: boolean }> {
    if (ended === "exclude") return { agents: await this.listLive(viewer), more: false };
    const rows = await endedAgentsQuery(this.d.db, viewer);
    const more = rows.length > ENDED_LIST_LIMIT;
    const shown = rows.slice(0, ENDED_LIST_LIMIT);
    return {
      agents: await this.summarize(
        shown.map((row) => ({ row, depth: 0 })),
        viewer,
      ),
      more,
    };
  }

  private async listLive(viewer: Viewer): Promise<AgentSummary[]> {
    const { shown, managers } = await this.liveTree(viewer);
    return this.summarize(shown, viewer, managers);
  }

  /** The live agents in tree order with their depth, and the principals read for them: rows only, no summary built. */
  private async liveTree(viewer: Viewer): Promise<{
    shown: { row: AgentRow; depth: number }[];
    managers: Managers;
  }> {
    const rows = await this.d.db
      .select()
      .from(schema.agents)
      .where(
        and(
          isNull(schema.agents.archivedAt),
          isNull(schema.agents.terminatedAt),
          visibleAgents(viewer),
        ),
      );
    const managers = await this.managersOf(rows, viewer);
    const order = treeOrder(
      rows.map((r) => ({
        ref: principalOf(r, managers).ref,
        handle: principalOf(r, managers).handle,
        displayName: r.displayName,
        reportsTo: reportsToOf(r, managers),
        kind: r.kind as "persistent" | "ephemeral" | "session",
        startedAt: r.createdAt.toISOString(),
      })),
    );
    const byRef = new Map(rows.map((r) => [principalOf(r, managers).ref, r]));
    const shown = order.map(({ ref, depth }) => {
      const row = byRef.get(ref);
      if (!row) throw new Error("tree order returned an unknown ref");
      return { row, depth };
    });
    return { shown, managers };
  }

  /**
   * The principals of `rows`, their managers and their terminators, read for those principals only. The rows are the
   * viewer's already; a manager or terminator it can't see (a Chief of Staff) comes back `hidden`, with the owner
   * label for its handle and no id, so a display never carries the real handle (vis §5).
   */
  private async managersOf(rows: AgentRow[], viewer: Viewer): Promise<Managers> {
    const ids = new Set<string>();
    for (const r of rows) {
      ids.add(r.id);
      ids.add(r.reportsTo);
      if (r.terminatedBy) ids.add(r.terminatedBy);
    }
    const all = [...ids];
    const seen: Managers = await principalsByIds(this.d.db, all, viewer);
    const hidden = all.filter((id) => !seen.has(id));
    if (hidden.length === 0) return seen;
    // The rows hold these ids, so their refs are already the viewer's to know; only the handle is withheld.
    const refs = await principalsByIds(this.d.db, hidden, SYSTEM);
    const owners = await this.d.db
      .select({ id: schema.agents.id, owner: schema.agents.reportsTo })
      .from(schema.agents)
      .where(inArray(schema.agents.id, hidden));
    for (const [id, p] of refs) {
      const owner = owners.find((o) => o.id === id)?.owner;
      const label = owner ? await ownerLabel(this.d.db, owner) : p.ref;
      seen.set(id, { id, ref: p.ref, kind: p.kind, handle: label, hidden: true });
    }
    return seen;
  }

  /** For each of these ids that is a session, its parent's ref: the config a session (and what it spawns) runs on. */
  private async sessionParentRefs(ids: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (ids.length === 0) return out;
    const sessions = await this.d.db
      .select({ id: schema.agents.id, parent: schema.agents.reportsTo })
      .from(schema.agents)
      .where(and(inArray(schema.agents.id, ids), eq(schema.agents.kind, "session")));
    const parents = await principalsByIds(
      this.d.db,
      sessions.flatMap((b) => (b.parent ? [b.parent] : [])),
      SYSTEM,
    );
    for (const b of sessions) {
      const p = b.parent ? parents.get(b.parent) : undefined;
      if (p && "id" in p) out.set(b.id, p.ref);
    }
    return out;
  }

  /**
   * For each session: whether its parent is archived, and for an archived one how it ended (spec §10): the cascade
   * (`archived_with_parent`), else from `archived_by`: itself, its parent, a human (with the name; a Chief of Staff acts
   * as its owner), or nobody (Brownie's idle end).
   */
  private async sessionEnds(sessions: AgentRow[]): Promise<
    Map<
      string,
      {
        parentArchived: boolean;
        parentChiefOfStaff: boolean;
        endedHow?: SessionEndedHow;
        endedByName?: string;
      }
    >
  > {
    const out = new Map<
      string,
      {
        parentArchived: boolean;
        parentChiefOfStaff: boolean;
        endedHow?: SessionEndedHow;
        endedByName?: string;
      }
    >();
    if (sessions.length === 0) return out;
    const { db } = this.d;
    const parents = new Map(
      (
        await db
          .select({
            id: schema.agents.id,
            archivedAt: schema.agents.archivedAt,
            chiefOfStaff: schema.agents.chiefOfStaff,
          })
          .from(schema.agents)
          .where(
            inArray(
              schema.agents.id,
              sessions.map((b) => b.reportsTo),
            ),
          )
      ).map((p) => [p.id, { archived: p.archivedAt !== null, chief: p.chiefOfStaff }]),
    );
    const enders = unique(
      sessions.flatMap((b) =>
        b.archivedAt && b.archivedBy && b.archivedBy !== b.id && b.archivedBy !== b.reportsTo
          ? [b.archivedBy]
          : [],
      ),
    );
    // A Chief of Staff acts for its owner: its end reads as the owner's.
    const chiefs = new Map(
      enders.length
        ? (
            await db
              .select({ id: schema.agents.id, owner: schema.agents.reportsTo })
              .from(schema.agents)
              .where(inArray(schema.agents.id, enders))
          ).map((a) => [a.id, a.owner])
        : [],
    );
    const userIds = unique(enders.map((id) => chiefs.get(id) ?? id));
    const names = new Map(
      userIds.length
        ? (
            await db
              .select({ id: schema.users.id, name: schema.users.name })
              .from(schema.users)
              .where(inArray(schema.users.id, userIds))
          ).map((u) => [u.id, u.name])
        : [],
    );
    for (const b of sessions) {
      const parentArchived = parents.get(b.reportsTo)?.archived ?? false;
      const parentChiefOfStaff = parents.get(b.reportsTo)?.chief ?? false;
      if (!b.archivedAt) {
        out.set(b.id, { parentArchived, parentChiefOfStaff });
        continue;
      }
      const ended: { endedHow: SessionEndedHow; endedByName?: string } = b.archivedWithParent
        ? { endedHow: "with_parent" }
        : !b.archivedBy
          ? { endedHow: "idle" }
          : b.archivedBy === b.id
            ? { endedHow: "handed_back" }
            : b.archivedBy === b.reportsTo
              ? { endedHow: "parent" }
              : {
                  endedHow: "human",
                  endedByName: names.get(chiefs.get(b.archivedBy) ?? b.archivedBy) ?? "",
                };
      out.set(b.id, { parentArchived, parentChiefOfStaff, ...ended });
    }
    return out;
  }

  /** The parsed agent.yaml of each ref (null when it doesn't parse or can't be read), read once per ref. */
  private yamlReader() {
    const seen = new Map<string, Promise<AgentYaml | null>>();
    return (ref: string) => {
      let p = seen.get(ref);
      if (!p) {
        p = this.d.configs.parsed(ref).then(
          (r) => ("yaml" in r ? r.yaml : null),
          () => null,
        );
        seen.set(ref, p);
      }
      return p;
    };
  }

  /** Each kit's `runner`, in order (undefined for a kit that sets none, or isn't indexed): a create's seeds. */
  private async kitRunners(names: string[]): Promise<(string | undefined)[]> {
    if (!names.length) return [];
    const byName = new Map((await this.d.kits.indexed()).map((k) => [k.name, k.config.runner]));
    return names.map((n) => byName.get(n));
  }

  /**
   * The runner of record (agent.yaml's `runner`, read leniently from that file alone), with its `sandboxed` capability:
   * false when it can't be read or isn't a live runner (rule 8 fails closed).
   */
  private async storedSandboxed(ref: string): Promise<boolean> {
    const name = await this.d.configs.runnerOf(ref);
    return name !== undefined && this.d.policy.sandboxedOf(name);
  }

  /**
   * The summaries of the shown rows only: their managers, their live reports (S7 §9.2: an ended agent has none to
   * count) and their config files are each read for those rows, never for every agent ever spawned.
   */
  private async summarize(
    shown: { row: AgentRow; depth: number }[],
    viewer: Viewer,
    knownManagers?: Managers,
  ): Promise<AgentSummary[]> {
    const { db } = this.d;
    if (shown.length === 0) return [];
    const rows = shown.map((s) => s.row);
    const managers = knownManagers ?? (await this.managersOf(rows, viewer));
    const yamlOf = this.yamlReader();
    const configOwners = await this.sessionParentRefs(
      rows.filter((r) => r.kind === "ephemeral").map((r) => r.reportsTo),
    );
    // A session looks like its parent: the colour is the parent's own (the avatar follows `configRef` below).
    const parentColor = new Map<string, number | null>();
    const parentIds = [
      ...new Set(rows.filter((r) => r.kind === "session").map((r) => r.reportsTo)),
    ];
    if (parentIds.length > 0)
      for (const p of await db
        .select({ id: schema.agents.id, color: schema.agents.color })
        .from(schema.agents)
        .where(inArray(schema.agents.id, parentIds)))
        parentColor.set(p.id, p.color);
    const liveIds = rows.filter((r) => !r.archivedAt && !r.terminatedAt).map((r) => r.id);
    const reportCount = new Map<string, number>();
    if (liveIds.length > 0)
      for (const r of await db
        .select({ managerId: schema.agents.reportsTo, n: count() })
        .from(schema.agents)
        .where(
          and(
            inArray(schema.agents.reportsTo, liveIds),
            liveAgent,
            // A session isn't a report: the Org count and the manager's restart scope leave it out (B2 §5).
            ne(schema.agents.kind, "session"),
          ),
        )
        .groupBy(schema.agents.reportsTo))
        if (r.managerId) reportCount.set(r.managerId, r.n);
    // Every agent's sessions, live and ended, not the deleted ("All sessions · N"): the web fetches the session list only when there is one.
    const sessionCount = new Map<string, number>();
    for (const r of await db
      .select({ ownerId: schema.agents.reportsTo, n: count() })
      .from(schema.agents)
      .where(
        and(
          inArray(
            schema.agents.reportsTo,
            rows.map((x) => x.id),
          ),
          eq(schema.agents.kind, "session"),
          isNull(schema.agents.deletedAt),
        ),
      )
      .groupBy(schema.agents.reportsTo))
      sessionCount.set(r.ownerId, r.n);
    const openTasks = new Map<string, number>();
    for (const r of await db
      .select({ agentId: schema.tasks.assigneeAgentId, n: count() })
      .from(schema.tasks)
      .where(
        and(
          inArray(
            schema.tasks.assigneeAgentId,
            rows.map((x) => x.id),
          ),
          inArray(schema.tasks.status, ["open", "in_progress"]),
        ),
      )
      .groupBy(schema.tasks.assigneeAgentId))
      if (r.agentId) openTasks.set(r.agentId, r.n);
    const sessionEnds = await this.sessionEnds(rows.filter((r) => r.kind === "session"));
    // Which of these named sessions share their name with another not-deleted session of the same agent (spec 3.2).
    const named = rows.filter((r) => r.kind === "session" && r.sessionName !== null);
    const repeating = new Set(
      named.length === 0
        ? []
        : (
            await db.execute(sql`select a.id from agents a where a.id in ${named.map((r) => r.id)}
              and exists (select 1 from agents o where o.reports_to = a.reports_to and o.kind = 'session'
                and o.deleted_at is null and o.id <> a.id and o.session_name = a.session_name)`)
          ).map((r) => String(r.id)),
    );
    // Whether each main has closed a turn: only then can a session start from it (spec §5.1).
    const turned = new Set(
      (
        await db
          .selectDistinct({ id: schema.turns.agentId })
          .from(schema.turns)
          .where(
            and(
              inArray(
                schema.turns.agentId,
                rows.filter((r) => r.kind !== "session").map((r) => r.id),
              ),
              isNotNull(schema.turns.endedAt),
            ),
          )
      ).map((t) => t.id),
    );
    const firstMessages = await firstMessagesOf(
      db,
      rows.filter((r) => r.kind === "session").map((r) => r.id),
    );
    // S9: schedules targeting each shown agent that are neither deleted nor done (the strip's link).
    const scheduleCount = new Map<string, number>();
    for (const r of await db
      .select({ agentId: schema.schedules.targetAgentId, n: count() })
      .from(schema.schedules)
      .where(
        and(
          inArray(
            schema.schedules.targetAgentId,
            rows.map((x) => x.id),
          ),
          isNull(schema.schedules.deletedAt),
          sql`not (${schema.schedules.runAt} is not null and ${schema.schedules.nextRunAt} is null)`,
        ),
      )
      .groupBy(schema.schedules.targetAgentId))
      scheduleCount.set(r.agentId, r.n);
    return Promise.all(
      shown.map(async ({ row: r, depth }) => {
        const ref = principalOf(r, managers).ref;
        // A session has no config of its own: it shows its parent's (B2 §5).
        const configRef = r.kind === "session" ? (managers.get(r.reportsTo)?.ref ?? ref) : ref;
        const yaml = await yamlOf(configRef);
        // A spawned agent runs on its spawner's credential (spec §9).
        // A hidden spawner's file is not read for a viewer who can't see it.
        const spawner = managers.get(r.reportsTo);
        const owner =
          r.kind === "ephemeral"
            ? spawner?.hidden
              ? null
              : // A session has no config: its spawned agents run on its parent's (I3).
                await yamlOf(configOwners.get(r.reportsTo) ?? spawner?.ref ?? "")
            : yaml;
        // A file that doesn't parse: the runner read leniently (display only).
        const runnerName = yaml?.runner ?? (await this.d.configs.runnerOf(configRef));
        // The harness is the file's alone: an unreadable file, or one naming none, leaves it unknown (never guessed).
        const harness = yaml?.harness ?? null;
        return {
          ref,
          handle: principalOf(r, managers).handle,
          displayName: r.displayName,
          description: r.description,
          kind: r.kind as "persistent" | "ephemeral" | "session",
          chiefOfStaff: r.chiefOfStaff,
          runner: runnerName === undefined ? null : runnerView(this.d.runners, runnerName),
          harness,
          harnessCapabilities:
            harness === null ? null : this.d.harnesses.get(harness).harnessCapabilities,
          reportsTo: reportsToOf(r, managers),
          model: yaml?.model ?? null,
          effort: yaml?.effort ?? null,
          reports: reportCount.get(r.id) ?? 0,
          sessionCount: sessionCount.get(r.id) ?? 0,
          canStartFromMain: turned.has(r.id),
          ...(r.kind === "session"
            ? {
                session: {
                  name: r.sessionName,
                  nameRepeats: repeating.has(r.id),
                  firstLine: firstLine(firstMessages.get(r.id)?.body ?? ""),
                  parentRef: managers.get(r.reportsTo)?.ref ?? "",
                  startedAt: r.createdAt.toISOString(),
                  parentArchived: false,
                  // Only while it is an ex-main now (ended by Start over): a restored one, or one ended since, is an ordinary session.
                  ...(r.wasMainUntil && r.archivedAt?.getTime() === r.wasMainUntil.getTime()
                    ? { wasMainUntil: r.wasMainUntil.toISOString() }
                    : {}),
                  ...sessionEnds.get(r.id),
                },
              }
            : {}),
          // Not drawn for a Chief of Staff, a spawned agent or an ended one; unavailable on a harness that can't fork.
          ...(r.chiefOfStaff || r.kind === "ephemeral" || r.archivedAt || r.terminatedAt
            ? {}
            : {
                sessions:
                  harness === null || !this.d.harnesses.get(harness).harnessCapabilities.sessions
                    ? ("unavailable" as const)
                    : ("offered" as const),
              }),
          openTasks: openTasks.get(r.id) ?? 0,
          scheduleCount: scheduleCount.get(r.id) ?? 0,
          // U2 §15.3: the agent's own copy, checked live from disk (never cached across responses).
          avatarVersion: await this.d.configs.avatarVersion(configRef),
          color: r.kind === "session" ? (parentColor.get(r.reportsTo) ?? null) : r.color,
          credential: owner?.credential ?? null,
          depth,
          archivedAt: r.archivedAt ? r.archivedAt.toISOString() : null,
          ...terminationFields(r, managers),
          ...(await this.d.runtimes.liveFields(r.id, {
            ...r,
            ref,
            ...(runnerName !== undefined ? { runner: runnerName } : {}),
            ...(yaml ? { browserOn: yaml.browser?.enabled ?? false } : {}),
          })),
        };
      }),
    );
  }

  /** A live agent's summary takes its depth from the live tree; an ended one's is read alone. */
  async summary(ref: string, viewer: Viewer): Promise<AgentSummary> {
    const [found] = await this.summaries([ref], viewer);
    if (!found) throw this.notFound();
    return found;
  }

  /**
   * The summaries of `refs`, in their order, built in one pass: the live tree is read once (rows, for the depths) and
   * only the agents asked for are summarized. 404 when any ref names no agent (or a live one outside the tree).
   */
  async summaries(refs: string[], viewer: Viewer): Promise<AgentSummary[]> {
    if (refs.length === 0) return [];
    const { shown: live, managers } = await this.liveTree(viewer);
    const liveByRef = new Map(live.map((s) => [principalOf(s.row, managers).ref, s]));
    const picked: { row: AgentRow; depth: number }[] = [];
    for (const ref of new Set(refs)) {
      const inTree = liveByRef.get(ref);
      if (inTree) {
        picked.push(inTree);
        continue;
      }
      const row = await agentRowByRef(this.d.db, ref, viewer);
      if (!row || (!row.archivedAt && !row.terminatedAt)) throw this.notFound();
      picked.push({ row, depth: 0 });
    }
    const built = await this.summarize(picked, viewer);
    const byRef = new Map(built.map((a) => [a.ref, a]));
    return refs.map((ref) => {
      const a = byRef.get(ref);
      if (!a) throw this.notFound();
      return a;
    });
  }

  /**
   * A parent's sessions (spec §7.1): one page of the live or the ended, deleted ones left out, and the counts of both
   * (the matches while `q` is set). The first message is PL2's LATERAL; `q` is escaped, so `%`, `_` and `\` match
   * themselves. Status and who ended an ended one come from the batched summaries.
   */
  async sessionList(ref: string, viewer: Viewer, query: SessionListQuery): Promise<SessionList> {
    const parent = await this.rowByRef(ref, viewer);
    const { db } = this.d;
    const ended = query.show === "ended";
    const key = ended ? sql`a.archived_at` : sql`a.last_activity_at`;
    const cursor = query.cursor === undefined ? null : decodeSessionCursor(query.cursor);
    const term = query.q?.trim();
    const pattern = term ? `%${term.replace(/[\\%_]/g, "\\$&")}%` : null;
    // An ex-main's reads main's rows inside its window (after the Start over before it, before its own): conversationWindow's rule.
    const row = { at: "m.created_at", state: "m.state", seq: "m.delivered_event_seq" };
    const prevEx = sql`(select o.id from agents o where o.reports_to = a.reports_to and o.kind = 'session'
      and o.was_main_until < a.was_main_until order by o.was_main_until desc limit 1)`;
    const firstMessage = sql`left join lateral (select m.body from messages m
      where m.to_id = case when a.was_main_until is not null then a.reports_to else a.id end
      and m.kind = 'message'
      and (a.was_main_until is null or (not ${afterStartOver(sql`a.id`, row)}
        and (${prevEx} is null or ${afterStartOver(prevEx, row)})))
      order by m.created_at, m.id limit 1) fm on true`;
    // The first line as `firstLine` derives it: the first line of the trimmed body, cut at 80 characters.
    const line = sql`left(btrim(split_part(btrim(coalesce(fm.body, ''), chr(32) || chr(9) || chr(13) || chr(10)), chr(10), 1), chr(32) || chr(9) || chr(13)), 80)`;
    const matches = pattern
      ? sql`and (a.session_name ilike ${pattern} escape '\\'
          or substring(p.handle from '[^-]*$') ilike ${pattern} escape '\\'
          or ${line} ilike ${pattern} escape '\\')`
      : sql``;
    const scope = sql`a.kind = 'session' and a.reports_to = ${parent.id} and a.deleted_at is null ${matches}`;
    const [counted, page] = await Promise.all([
      db.execute(
        sql`select (count(*) filter (where a.archived_at is null))::int as live,
            (count(*) filter (where a.archived_at is not null))::int as ended
          from agents a join principals p on p.id = a.id ${pattern ? firstMessage : sql``}
          where ${scope}`,
      ),
      db.execute(sql`select a.id, p.ref, p.handle,
          to_char(${key} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as sort_key,
          a.session_name, a.started_from, a.was_main_until, a.archived_at, a.last_activity_at, a.error_kind,
          (a.was_main_until is not null and a.was_main_until = a.archived_at) as was_main,
          sp.kind as starter_kind, sp.ref as starter_ref, sp.handle as starter_handle, su.name as starter_name,
          fm.body as first_body, lm.body as latest_body, lm.created_at as latest_at,
          (a.session_name is not null and exists (select 1 from agents o where o.reports_to = a.reports_to
            and o.kind = 'session' and o.deleted_at is null and o.id <> a.id
            and o.session_name = a.session_name)) as name_repeats
        from agents a join principals p on p.id = a.id
        ${firstMessage}
        left join lateral (select m.body, m.created_at from messages m where m.from_id = a.id
          and m.to_id = a.reports_to and m.kind = 'message' order by m.created_at desc, m.id desc limit 1) lm on true
        left join principals sp on sp.id = a.started_by
        left join users su on su.id = a.started_by
        where ${scope} and ${ended ? sql`a.archived_at is not null` : sql`a.archived_at is null`}
          ${
            cursor
              ? sql`and (${key} < ${cursor[0]}::timestamptz
                  or (${key} = ${cursor[0]}::timestamptz and a.id > ${cursor[1]}))`
              : sql``
          }
        order by ${key} desc, a.id
        limit ${query.limit + 1}`),
    ]);
    const c = (counted as unknown as { live: number; ended: number }[])[0];
    const all = page as unknown as SessionRecord[];
    const rows = all.slice(0, query.limit);
    const last = rows.at(-1);
    const summaries = await this.summaries(
      rows.map((r) => r.ref),
      viewer,
    );
    const byRef = new Map(summaries.map((x) => [x.ref, x]));
    const iso = (d: Date | string) => new Date(d).toISOString();
    return {
      rows: rows.map((r): SessionRow => {
        const s = byRef.get(r.ref);
        const endedHow = r.archived_at
          ? r.was_main
            ? ("was_main" as const)
            : s?.session?.endedHow
          : undefined;
        const from = r.started_from;
        return {
          ref: r.ref,
          handle: r.handle,
          name: r.session_name,
          id: r.handle.slice(r.handle.lastIndexOf("-") + 1),
          nameRepeats: r.name_repeats,
          status: s?.status ?? "hibernated",
          startedFrom: from === "main" || from === "empty" ? from : null,
          startedBy:
            r.starter_kind === "human"
              ? { kind: "human", name: r.starter_name ?? "" }
              : r.starter_kind === "agent" && r.starter_ref && r.starter_handle
                ? { kind: "agent", ref: r.starter_ref, handle: r.starter_handle }
                : null,
          wasMainUntil: r.was_main_until ? iso(r.was_main_until) : null,
          ...(endedHow ? { endedHow } : {}),
          ...(r.archived_at ? { endedAt: iso(r.archived_at) } : {}),
          ...(endedHow === "human" && s?.session?.endedByName
            ? { endedByName: s.session.endedByName }
            : {}),
          errorKind: (r.error_kind as SessionRow["errorKind"]) ?? null,
          lastActivityAt: iso(r.last_activity_at),
          firstLine: firstLine(r.first_body ?? ""),
          latestToMain:
            r.latest_body === null ? null : { body: r.latest_body, at: iso(r.latest_at as Date) },
        };
      }),
      counts: { live: c?.live ?? 0, ended: c?.ended ?? 0 },
      nextCursor:
        all.length > query.limit && last ? encodeSessionCursor([last.sort_key, last.id]) : null,
    };
  }

  /** The agent's own `config/avatar.svg` (U2 §15.3 link checks), or null; 404 for an unknown ref. */
  async avatar(ref: string, viewer: Viewer): Promise<{ version: string; body: Buffer } | null> {
    const row = await this.rowByRef(ref, viewer);
    // A session has no config of its own: it shows its parent's avatar.
    if (row.kind === "session") {
      const parent = (await this.sessionParentRefs([row.id])).get(row.id);
      return parent ? this.d.configs.avatar(parent) : null;
    }
    return this.d.configs.avatar(ref);
  }

  /** S7 §9.3: a spawned agent follows its spawner; it is terminated, never edited. */
  private assertPersistent(row: AgentRow) {
    if (row.kind === "ephemeral")
      throw new ApiError(
        409,
        "ephemeral_agent",
        "Spawned agents can't be edited; terminate it instead.",
      );
  }

  /** S7 §5.7: the spawner's row first, `FOR NO KEY UPDATE` (never `FOR UPDATE`), before any child row. */
  private async lockAgent(tx: Tx, id: string) {
    const [r] = await tx
      .select()
      .from(schema.agents)
      .where(eq(schema.agents.id, id))
      .for("no key update");
    return r;
  }

  private notFound() {
    return new ApiError(404, "agent_not_found", "No agent at this ref");
  }

  private async rowByRef(ref: string, viewer: Viewer): Promise<AgentRow> {
    const row = await agentRowByRef(this.d.db, ref, viewer);
    if (!row) throw this.notFound();
    return row;
  }

  /**
   * Spec §7.1, at create: the pick (which must exist), else the only credential, else refused. What it returns is
   * written into agent.yaml.
   */
  private async createCredential(picked: string | undefined, harness: HarnessId): Promise<string> {
    const rows = await this.d.db
      .select({ name: schema.credentials.name, harness: schema.credentials.harness })
      .from(schema.credentials);
    if (picked !== undefined) {
      // A pick for another harness is refused by `validateConfigWrite` below, with both labels.
      if (!rows.some((c) => c.name === picked))
        throw new FieldError("credential", FIELD_MSG.chooseCredential);
      return picked;
    }
    // Only the agent's harness's credentials can be picked for it.
    const names = rows.filter((c) => c.harness === harness).map((c) => c.name);
    const [only] = names;
    if (names.length === 1 && only) return only;
    throw new FieldError("credential", NO_CREDENTIAL(names));
  }

  /** In the write transaction: a human manager is still enabled (FOR SHARE serializes with a disable). */
  private async assertUserEnabled(tx: Tx, manager: Manager | undefined) {
    if (manager?.kind !== "human") return;
    const rows = await tx
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(and(eq(schema.users.id, manager.id), isNull(schema.users.disabledAt)))
      .for("share");
    if (!rows.length) throw new FieldError("reportsTo", FIELD_MSG.chooseManager);
  }

  /**
   * The agent an org tool's argument names (a mention, a ref or a handle), for the services that take refs, with the
   * plain-mention warning when it was a plain handle. A ref nobody holds is refused with the fix-it sentence; a name that
   * isn't an agent is a 404.
   */
  async agentOf(
    raw: string,
    viewer: Viewer,
  ): Promise<{ ref: string; handle: string; mention: string; warning?: string }> {
    const r = await resolveAgentArg(this.d.db, raw, viewer);
    if (r.kind === "unknown_ref") throw new OrgRefusedError(unknownRefError(r.ref));
    if (r.kind === "not_agent")
      throw new ApiError(404, "agent_not_found", `No agent named ${r.name}`);
    return {
      ref: r.ref,
      handle: r.handle,
      mention: agentMentionOf({ ref: r.ref, handle: r.handle }),
      ...(r.warning ? { warning: r.warning } : {}),
    };
  }

  /** `agentOf` for a manager, who may be an agent or a person: an agent writer's unknown ref gets the fix-it sentence. */
  async managerHandleOf(
    raw: string,
    viewer: Viewer,
  ): Promise<{ handle: string; warning?: string }> {
    const r = await resolveArg(this.d.db, raw, viewer);
    if (r.kind === "unknown_ref") throw new OrgRefusedError(unknownRefError(r.ref));
    if (r.kind === "principal")
      return { handle: r.p.handle, ...(r.warning ? { warning: r.warning } : {}) };
    return { handle: raw.trim().replace(/^@/, "") };
  }

  private async resolveManager(raw: string, viewer: Viewer): Promise<Manager> {
    const refuse = () => new FieldError("reportsTo", FIELD_MSG.chooseManager);
    const r = await resolveArg(this.d.db, raw, viewer);
    if (r.kind !== "principal") throw refuse();
    const { p } = r;
    if (p.kind === "human") {
      const [u] = await this.d.db
        .select({ id: schema.users.id, name: schema.users.name })
        .from(schema.users)
        .where(and(eq(schema.users.id, p.id), isNull(schema.users.disabledAt)));
      if (!u) throw refuse();
      return { kind: "human", ...u, ref: p.ref, handle: p.handle };
    }
    const [m] = await this.d.db
      .select()
      .from(schema.agents)
      .where(
        and(
          eq(schema.agents.id, p.id),
          eq(schema.agents.kind, "persistent"),
          isNull(schema.agents.archivedAt),
          isNull(schema.agents.terminatedAt),
        ),
      );
    // S7 §9.3: no spawned managers, so reports never hang under an agent that gets terminated.
    if (!m) throw refuse();
    if (m.chiefOfStaff) throw new FieldError("reportsTo", CHIEF_LOCKS.manages);
    return { kind: "agent", row: m, ref: p.ref, handle: p.handle };
  }

  /** Rule 8 for an agent actor: it never reaches a runner that isn't sandboxed. A human is never judged by it. */
  private assertSandboxed(
    actor: Actor,
    touched: Parameters<typeof touchesUnsandboxed>[0],
    harness?: HarnessId,
  ) {
    // A harness with a `localRisk` has its own sentence (spec §13.1); other writes keep today's.
    if (!actsAsHuman(actor) && touchesUnsandboxed(touched))
      throw new OrgRefusedError(localRefusalFor(harness));
  }

  /** Rule 8 for an existing agent: its runner from agent.yaml; one that can't be read counts as not sandboxed. */
  private async assertAgentSandboxed(actor: Actor, ref: string) {
    if (actsAsHuman(actor)) return;
    this.assertSandboxed(
      actor,
      { agentSandboxed: await this.storedSandboxed(ref) },
      await this.d.configs.harnessOf(ref),
    );
  }

  /**
   * Rule 8 for create: the runner it resolves to (`sandboxed`, when known yet; else the body's pick). A pick this server
   * has no runner for isn't judged here: the create refuses it by name (UNKNOWN_RUNNER) once it resolves the runner.
   */
  private assertCreateSandboxed(
    b: CreateAgentBody,
    actor: Actor,
    sandboxed?: boolean,
    harness: HarnessId | undefined = b.harness,
  ) {
    const picked =
      b.runner !== undefined && this.d.runners.get(b.runner)
        ? this.d.policy.sandboxedOf(b.runner)
        : undefined;
    this.assertSandboxed(actor, { agentSandboxed: sandboxed ?? picked }, harness);
  }

  /** The handle of a Chief of Staff's owner (its manager): where its agents report when it names no one. */
  async ownerHandleOf(actor: Actor): Promise<string> {
    if (actor.kind !== "agent")
      throw new OrgRefusedError("You have no owner to report to; name who the agent reports to.");
    return this.handleOfId((await this.agentRowById(actor.id)).reportsTo);
  }

  private async agentRowById(id: string): Promise<AgentRow> {
    const [r] = await this.d.db.select().from(schema.agents).where(eq(schema.agents.id, id));
    if (!r) throw this.notFound();
    return r;
  }

  /** `chief`: the create is a Chief of Staff's (ChiefOfStaffService is its only caller). */
  async create(
    b: CreateAgentBody,
    actor: Actor,
    warnings: string[] = [],
    chief?: ChiefCreate,
  ): Promise<AgentSummary> {
    const handleOk = handleSchema.safeParse(b.handle);
    if (!handleOk.success)
      throw new FieldError("handle", handleOk.error.issues[0]?.message ?? FIELD_MSG.handleInvalid);
    if (!actsAsHuman(actor))
      this.assertCreateSandboxed(
        b,
        actor,
        undefined,
        b.harness ?? (b.profile ? await this.d.profiles.harnessOf(b.profile) : undefined),
      );
    const viewer = await viewerOfActor(this.d.db, actor);
    return this.d.lock.run(`create:${b.handle}`, () =>
      this.createLocked(b, actor, viewer, warnings, chief),
    );
  }

  private async createLocked(
    b: CreateAgentBody,
    actor: Actor,
    viewer: Viewer,
    warnings: string[],
    chief?: ChiefCreate,
  ): Promise<AgentSummary> {
    const { db, workspace, configs } = this.d;
    // The cheap pre-read before materialising; the principal insert in the transaction is the guarantee (spec §4.1).
    // As the system: a handle is taken whoever holds it, a hidden Chief of Staff included (vis §8, accepted leak).
    if ((await principalsByHandles(db, [b.handle], SYSTEM)).size) throw handleTaken();
    // Spec §4.3: the body's description's mentions are stored as `<@ref>`; an unknown ref refuses the create.
    // An empty description is an explicit one, kept over the profile's (spec §8.1).
    const given =
      b.description === undefined
        ? undefined
        : b.description === ""
          ? ""
          : (await resolveField(db, b.description, actor.kind, "description", viewer, warnings))
              .text;
    // Spec §8.1: no profile is a blank agent; nothing below reads one then.
    const profile = b.profile
      ? { name: b.profile, ...(await this.d.profiles.loadValid(b.profile)) }
      : null;
    // Spec §5.2, §8.1: the body's description, else the profile's (a human wrote it); the body's display name, else the
    // handle (a profile's display name labels the profile, not each agent made from it).
    const description = given ?? profile?.config.description ?? "";
    const displayName = b.displayName ?? b.handle;
    // Runners spec §6.3: the runner is resolved once, here, and written into agent.yaml: the body's, else the
    // profile's, else the first of its kits that sets one, else the team's default. An unknown name is refused by name,
    // never replaced by a fallback.
    const runnerName = resolveRunnerAtCreate({
      ...(b.runner !== undefined ? { chosen: b.runner } : {}),
      ...(profile?.config.runner !== undefined ? { profile: profile.config.runner } : {}),
      kits: await this.kitRunners(b.kits ?? profile?.config.kits ?? []),
      ...(this.d.teamDefaultRunner() !== undefined
        ? { teamDefault: this.d.teamDefaultRunner() }
        : {}),
    });
    const runner = this.d.runners.get(runnerName);
    if (!runner) throw new FieldError("runner", UNKNOWN_RUNNER(runnerName));
    const { sandboxed, image } = runner.isolation.capabilities;
    if (!image && b.image) throw new FieldError("image", noImageMessage(runner.isolation.kind));
    // Re-check under the lock against the profile as just parsed: the index may have moved since the pre-check.
    if (!actsAsHuman(actor))
      this.assertCreateSandboxed(b, actor, sandboxed, profile?.config.harness ?? b.harness);
    // Judged on the runner written, however it resolved, by its capabilities (runners spec §5.3). A human's create from
    // a profile that itself names this runner is exempt from its being turned off (the profile warns instead) unless the
    // body picked it; an agent actor's never is, a Chief of Staff included (CoS spec §3.3). Bypass needs a sandbox always.
    if (!sandboxed) {
      const profileNamedIt =
        actor.kind === "human" && profile?.config.runner === runnerName && b.runner === undefined;
      const status = this.d.runners.status(runnerName);
      if (!profileNamedIt && status.state === "unavailable")
        throw new FieldError("runner", status.reason);
      if (profile?.config.permissionMode === "bypass")
        throw new FieldError("runner", FIELD_MSG.bypassNeedsSandbox);
    }
    // Spec §16: a profile's harness is the agent's, copied verbatim; a blank agent names its own.
    const profileHarness = profile?.config.harness;
    if (b.harness !== undefined && profileHarness !== undefined && b.harness !== profileHarness)
      throw new FieldError("harness", HARNESS_FIXED);
    const harness = profileHarness ?? b.harness;
    if (harness === undefined) throw new FieldError("harness", "Pick a harness.");
    if (!this.d.harnesses.installed(harness))
      throw new FieldError(
        "harness",
        HARNESS_NOT_INSTALLED(this.d.harnesses.get(harness).label),
        "harness_not_installed",
      );
    const credential = await this.createCredential(b.credential, harness);
    const manager = await this.resolveManager(b.reportsTo, viewer);

    // Spec §8.1: the profile is copied into the new agent's config, plus the body's credential and may_spawn.
    const copy = profile ? readProfileCopy(profile, profile.name) : NO_PROFILE_COPY;
    const { profileYaml, persona } = copy;
    const files = copyFiles(
      copy,
      agentYamlText(profileYaml, {
        harness,
        runner: runnerName,
        credential,
        ...(b.image !== undefined ? { image: b.image } : {}),
        ...(b.model !== undefined ? { model: b.model } : {}),
        ...(b.effort !== undefined ? { effort: b.effort } : {}),
        ...(b.kits ? { kits: b.kits } : {}),
        ...(b.maySpawn ? { maySpawn: b.maySpawn } : {}),
      }),
    );
    const contents = (f: Record<AgentConfigFile, string | null>) =>
      Object.fromEntries(Object.entries(f).map(([k, content]) => [k, { content }])) as Record<
        AgentConfigFile,
        { content: string | null }
      >;
    const parsed = configs.parse(contents(files));
    if ("issues" in parsed) throw configInvalid(parsed.issues);
    // Spec §10.2: the one validator, with nothing before (a create).
    const efforts = await effortLookupFor(this.d.harnesses, parsed.doc);
    const issues = validateConfigWrite({
      ...(efforts ? { efforts } : {}),
      target: "agent",
      persistent: true,
      before: null,
      after: parsed.doc,
      ...(persona !== null ? { afterPersona: persona } : {}),
      actor: PROFILE_AUTHOR,
      handle: b.handle,
      // Fails closed: an owner that can't be resolved can't use a Google sign-in (spec §16 M3).
      ownerId:
        manager.kind === "agent" ? ((await owningUserId(db, manager.row)) ?? null) : manager.id,
      refs: await configRefs(db, this.d.kits, "write"),
      // Read only for an agent actor: an agent's create is judged on its additions below.
      localKits: new Set(),
      runners: this.d.runners,
      acknowledgedRisk: b.acknowledgedRisk,
    }).filter((i) => i.severity === "error");
    if (!actsAsHuman(actor)) {
      // The agent is judged on what it changed from the profile's copy (the human-written baseline): its own
      // credential and may_spawn are on its allowlist. The runner is its pick at creation (spec §10.1;
      // one outside a sandbox was already refused by assertCreateSandboxed), so the baseline carries the resolved runner.
      const baseline = configs.parse(
        contents({
          ...files,
          "agent.yaml": agentYamlText(profileYaml, { harness, runner: runnerName }),
        }),
      );
      if ("issues" in baseline) throw configInvalid(baseline.issues);
      const was = baseline.doc.yaml;
      issues.push(
        ...agentPolicyIssues({
          actsAsHuman: actsAsHuman(actor),
          target: "agent",
          harness,
          before: baseline.doc,
          after: parsed.doc,
          frozen: {
            runner: runnerName,
            image: typeof was.image === "string" ? was.image : null,
            permission_mode: typeof was.permission_mode === "string" ? was.permission_mode : "auto",
          },
        }),
      );
      // Nor a kit an agent or profile outside a sandbox carries (Or §18a item 3, as in Configure): the profile's kits are a
      // human's, so only a kit the body adds beyond them counts. The schema passed, so each entry is a kit name.
      const kits = strs(parsed.doc.yaml.kits);
      const had = new Set(strs(was.kits));
      const local = await this.d.kits.locallyCarried(kits.filter((k) => !had.has(k)));
      kits.forEach((k, n) => {
        if (local.has(k))
          issues.push({
            severity: "error",
            file: "agent.yaml",
            path: `kits.${n}`,
            message: KIT_LOCAL_REFUSAL,
          });
      });
    }
    if (issues.length) throw configInvalid(issues);
    // Spec §4.4: the principal first (it settles the handle and gives the ref the folder is named by), then the
    // config under the ref's lock (its documents and its drive folder), then the rows. A failure after the config
    // removes what this create made (AgentConfigStore.create isn't transactional); the rollback removes the principal.
    const made: {
      id?: string;
      ref?: string;
      stage: "principal" | "folder" | "rows";
      config: boolean;
    } = { stage: "principal", config: false };
    let id: string;
    try {
      id = await db.transaction(async (tx) => {
        // A Chief of Staff's id is derived, so a second create finds it here: never a random id in its place.
        if (chief) {
          const [held] = await tx
            .select({ id: schema.agents.id })
            .from(schema.agents)
            .where(eq(schema.agents.id, chief.id));
          if (held) throw chiefExists();
        }
        const principal = await createPrincipal(
          tx,
          "agent",
          b.handle,
          chief ? () => chief.id : undefined,
        ).catch(async (err) => {
          // Another process created this owner's Chief of Staff since the check above: its principal holds the derived
          // id (the in-process mutex only serializes this process).
          if (chief && (await principalById(tx, chief.id))) throw chiefExists();
          throw err;
        });
        const { id } = principal;
        made.id = id;
        made.ref = principal.ref;
        made.stage = "folder";
        await workspace.lock.run(principal.ref, async () => {
          const written = Object.fromEntries(
            Object.entries(files).filter(([, c]) => c !== null),
          ) as Partial<Record<AgentConfigFile, string>>;
          await configs.create({ id, ref: principal.ref }, written, copy.fromProfile);
          made.config = true;
          await workspace.checkCreate(profile?.config.skills ?? []);
        });
        made.stage = "rows";
        await this.assertUserEnabled(tx, manager);
        await tx.insert(schema.agents).values({
          id,
          displayName,
          description,
          // The profile's description is a human's; only a body description is the agent's own.
          descriptionBy: given !== undefined && actor.kind === "agent" ? actor.id : null,
          reportsTo: manager.kind === "agent" ? manager.row.id : manager.id,
          chiefOfStaff: chief !== undefined,
        });
        // The owner has started: onboarding is over, in the same transaction as the agent.
        if (chief)
          await tx
            .update(schema.users)
            .set({ onboarding: "done" })
            .where(eq(schema.users.id, chief.userId));
        // The greeting is a real row, delivered: the owner's chat opens with it and no model turn is spent.
        if (chief)
          await tx.insert(schema.messages).values({
            id: randomUUID(),
            kind: "message",
            fromId: id,
            toId: chief.userId,
            recipientIds: [chief.userId],
            body: chief.welcome,
            state: "delivered",
            deliveredAt: new Date(),
          });
        return id;
      });
    } catch (err) {
      if (err instanceof HandleTakenError) throw handleTaken();
      const { id: madeId, ref } = made;
      if (madeId && ref && made.stage !== "principal")
        await configs.discard({ id: madeId, ref }).catch(() => {});
      throw made.stage === "folder" ? materializeFailure(err, actor) : err;
    }
    await this.peerEvents(id, { kind: "joined", ...this.byOf(actor) }, noPeers);
    await this.d.acl?.attempt(orgChangeJobs(id, { shared: true }));
    const ref = made.ref;
    if (!ref) throw new Error("create finished without a principal");
    await this.d.publishPrincipal(id);
    if (this.d.created) await this.d.created.agentCreated(actor, { id, ref, handle: b.handle });
    else await this.orgAction(actor, "agent_created", ref);
    return this.summary(ref, viewer);
  }

  /** Runs a plan's writes in one transaction that first locks the agent's row (`ConfigService.configure` calls it too). */
  async writePlan(plan: UpdatePlan): Promise<void> {
    await this.d.db.transaction(async (tx) => {
      await this.lockAgent(tx, plan.row.id);
      await plan.write(tx);
    });
  }

  /**
   * Validates an identity change outside any transaction, with no writes (configuration is saved as files, through
   * `ConfigService`, and the identity path never changes the runtime): the field rules, the new manager (active,
   * no cycle) and the new handle being free. Returns its writes: `write(tx)` runs in the caller's transaction after it
   * locked the row (it locks nothing itself), `after()` the refresh, peer events and restarts once that commits.
   *
   * The restart set (spec §13.3a): the colour alone restarts nothing. Any other change restarts the agent when idle,
   * because its generated context or tools name it (`You are <@ref|handle>` opens it). A display name, description,
   * manager or handle change also restarts its live direct reports, whose context names their manager.
   */
  async planUpdate(
    ref: string,
    b: IdentityChanges,
    actor: Actor,
    warnings: string[] = [],
  ): Promise<UpdatePlan> {
    const { db, runtimes } = this.d;
    const viewer = await viewerOfActor(db, actor);
    const row = await this.rowByRef(ref, viewer);
    this.assertPersistent(row);
    await this.assertAgentSandboxed(actor, ref);
    /** `self`: restarts the agent; `reports`: restarts its live direct reports too. */
    const changed = { self: false, reports: false };
    let moved: { to: string } | undefined;
    let movedTo: Manager | undefined;
    const set: Partial<typeof schema.agents.$inferInsert> = {};

    if (b.displayName !== undefined && b.displayName !== row.displayName) {
      set.displayName = b.displayName;
      changed.reports = true;
    }
    // Spec §4.3: the description's mentions are stored as `<@ref>`; an unknown ref refuses the change.
    const description =
      b.description === undefined
        ? undefined
        : (await resolveField(db, b.description, actor.kind, "description", viewer, warnings)).text;
    if (description !== undefined && description !== row.description) {
      set.description = description;
      set.descriptionBy = actor.kind === "agent" ? actor.id : null;
      changed.reports = true;
    }
    // A handle is the principal's, written to `principals`. Checked free here, before any write; `rename` still maps a
    // conflict a concurrent write commits in between.
    const renamed =
      b.handle !== undefined && b.handle !== (await this.handleOfId(row.id)) ? b.handle : undefined;
    if (renamed !== undefined) {
      // A Chief of Staff's handle is fixed, for everyone.
      if (row.chiefOfStaff) throw new FieldError("handle", chiefBuiltIn("handle"));
      // As the system: a handle is taken whoever holds it (vis §8, accepted leak).
      const holder = (await principalsByHandles(db, [renamed], SYSTEM)).get(renamed);
      if (holder && holder.id !== row.id) throw handleTaken();
      changed.reports = true;
    }
    // Shown, never fed to the process: the colour alone restarts nothing.
    if (b.color !== undefined && b.color !== row.color) set.color = b.color;
    if (b.reportsTo !== undefined) {
      const manager = await this.resolveManager(b.reportsTo, viewer);
      if (manager.kind === "agent") await this.assertNoCycle(row.id, manager.row);
      const managerId = manager.kind === "agent" ? manager.row.id : manager.id;
      if (managerId !== row.reportsTo) {
        if (row.chiefOfStaff) throw new FieldError("reportsTo", CHIEF_LOCKS.reportsTo);
        set.reportsTo = managerId;
        moved = {
          to: await mentionOfPrincipal(db, manager.kind === "agent" ? manager.row.id : manager.id),
        };
        movedTo = manager;
        changed.reports = true;
      }
    }
    const before = moved ? await this.snapshot(row.id) : undefined;

    return {
      row,
      write: async (tx) => {
        await this.assertUserEnabled(tx, movedTo);
        if (renamed !== undefined) await this.rename(tx, row.id, renamed);
        if (Object.keys(set).length)
          await tx.update(schema.agents).set(set).where(eq(schema.agents.id, row.id));
        // A session's stored display name leads with its parent's: rewritten in the same transaction (Q64).
        if (set.displayName !== undefined) await this.renameSessions(tx, row.id, set.displayName);
      },
      after: async (opts = {}) => {
        if (renamed !== undefined || Object.keys(set).length)
          await this.orgAction(actor, "agent_updated", ref);
        // After a rename the loaded runtime's cached handle is stale (it names the agent in refusals and logs).
        await runtimes.refresh(row.id);
        if (renamed !== undefined || set.displayName !== undefined || set.color !== undefined)
          await this.d.publishPrincipal(row.id);
        // A session wears its parent's colour: its principal item (mention chips) is republished with it.
        if (set.color !== undefined)
          for (const b of await this.d.db
            .select({ id: schema.agents.id })
            .from(schema.agents)
            .where(and(eq(schema.agents.reportsTo, row.id), eq(schema.agents.kind, "session"))))
            await this.d.publishPrincipal(b.id);
        if (moved && before)
          await this.peerEvents(
            row.id,
            { kind: "moved", to: moved.to, ...this.byOf(actor) },
            before,
          );
        // Spec §7.3: its managers read its folder and every folder below it, so the whole subtree is rewritten.
        if (moved) await this.d.acl?.attempt(orgChangeJobs(row.id, { reports: true }));
        // I7 §9.5: an agent that edits itself is woken by the restart it asked for.
        const self = actor.kind === "agent" && actor.id === row.id;
        const restartSelf = changed.self || changed.reports;
        const filesChecked = restartSelf && opts.files !== undefined;
        if (restartSelf) {
          // The file check first: an idle agent begins its restart on the first request, and a request made once the
          // stop has begun records nothing. The identity's own request then joins it (or starts it, with no file diff).
          if (opts.files)
            await runtimes.requestRestart(row.id, {
              current: opts.files,
              ...(self ? { wake: true } : {}),
            });
          await (self
            ? runtimes.requestRestart(row.id, { wake: true })
            : runtimes.requestRestart(row.id));
        }
        let reports = 0;
        if (changed.reports) {
          const live = await db
            .select({ id: schema.agents.id })
            .from(schema.agents)
            .where(and(eq(schema.agents.reportsTo, row.id), liveAgent));
          for (const r of live) await runtimes.requestRestart(r.id);
          reports = live.length;
        }
        return {
          agent: await this.summary(ref, viewer),
          restart: { self: restartSelf, reports, ...(filesChecked ? { filesChecked } : {}) },
        };
      },
    };
  }

  /** Rewrites every session of `parentId` (live or archived) to `<display name> · <name or suffix>`. */
  private async renameSessions(tx: Tx, parentId: string, displayName: string) {
    const sessions = await tx
      .select({
        id: schema.agents.id,
        sessionName: schema.agents.sessionName,
        handle: schema.principals.handle,
      })
      .from(schema.agents)
      .innerJoin(schema.principals, eq(schema.principals.id, schema.agents.id))
      .where(and(eq(schema.agents.reportsTo, parentId), eq(schema.agents.kind, "session")));
    for (const b of sessions)
      await tx
        .update(schema.agents)
        .set({ displayName: sessionDisplayName(displayName, b.sessionName, b.handle) })
        .where(eq(schema.agents.id, b.id));
  }

  /** Writes the agent's new handle in the caller's transaction; a handle another principal holds is a field error. */
  private async rename(tx: Tx, id: string, handle: string) {
    try {
      await tx.update(schema.principals).set({ handle }).where(eq(schema.principals.id, id));
    } catch (err) {
      if (isHandleTaken(err)) throw handleTaken();
      throw err;
    }
  }

  /** Walks reportsTo upward from the new manager; reaching the agent itself is a cycle. */
  private async assertNoCycle(id: string, manager: AgentRow) {
    const seen = new Set<string>();
    let cur: AgentRow | undefined = manager;
    while (cur && !seen.has(cur.id)) {
      if (cur.id === id) throw new FieldError("reportsTo", FIELD_MSG.reportsCycle);
      seen.add(cur.id);
      if (!cur.reportsTo) return;
      const [next] = await this.d.db
        .select()
        .from(schema.agents)
        .where(eq(schema.agents.id, cur.reportsTo));
      cur = next;
    }
  }

  private async handleOfId(agentId: string): Promise<string> {
    const p = await principalById(this.d.db, agentId);
    if (!p) throw new Error(`No principal ${agentId}`);
    return p.handle;
  }

  /**
   * Archives an agent (B3 §8.1). A session may archive itself, its parent may archive it, and a human or a Chief of Staff
   * may archive any agent but a Chief of Staff; any other agent actor is refused. `confirm` agrees to what ends with it:
   * a session's working spawned agents, or a parent's live sessions (which are archived first, by this same path).
   */
  async archive(
    ref: string,
    actor: Actor,
    opts: { confirm?: boolean } = {},
  ): Promise<AgentSummary> {
    const { db } = this.d;
    const viewer = await viewerOfActor(db, actor);
    const row = await this.rowByRef(ref, viewer);
    // The lock first: it holds for the Chief of Staff itself and for its owner alike.
    if (row.chiefOfStaff) throw chiefLocked(CHIEF_LOCKS.archive);
    const own =
      actor.kind === "agent" &&
      row.kind === "session" &&
      (actor.id === row.id || actor.id === row.reportsTo);
    if (actor.kind === "agent" && !own) {
      if (actor.id === row.id) throw new OrgRefusedError("Ask a human to archive you.");
      if (!(await this.isChief(actor.id)))
        throw new OrgRefusedError(
          `You can archive only your own sessions, or yourself if you are a session. Ask a human to archive @${await this.handleOfId(row.id)}.`,
        );
    }
    // A session has no config of its own: rule 8 reads its parent's. Its own end, or its parent's, is not that rule's
    // (an agent managing an agent outside a sandbox).
    if (!own)
      await this.assertAgentSandboxed(
        actor,
        row.kind === "session" ? await this.refOfId(row.reportsTo) : ref,
      );
    this.assertPersistent(row);
    if (row.archivedAt) return this.summary(ref, viewer);
    const by: Archiver = {
      actor,
      principalId:
        actor.kind === "agent" ? actor.id : viewer.kind === "human" ? viewer.userId : null,
    };
    await this.archiveRow(row, by, { confirm: opts.confirm === true, withParent: false });
    return this.summary(ref, viewer);
  }

  /**
   * B3 §8.1 (Q113): Brownie's archive of a session (the idle end): `archived_by` null, no confirm, no permission
   * check. A session whose spawned agent works is skipped (the caller skips it too, but rechecked here, right before its
   * spawned agents would be terminated). A session already archived is left as it is. Resolves
   * whether this call archived it (false: it was already archived, or never a session).
   */
  async archiveByServer(agentId: string): Promise<boolean> {
    const row = await this.rowById(agentId);
    if (!row || row.archivedAt || row.kind !== "session") return false;
    return this.archiveRow(row, null, { confirm: true, withParent: false, idle: true });
  }

  private async rowById(id: string): Promise<AgentRow | undefined> {
    const [r] = await this.d.db.select().from(schema.agents).where(eq(schema.agents.id, id));
    return r;
  }

  private async isChief(agentId: string): Promise<boolean> {
    const [r] = await this.d.db
      .select({ chief: schema.agents.chiefOfStaff })
      .from(schema.agents)
      .where(eq(schema.agents.id, agentId));
    return r?.chief === true;
  }

  private async refOfId(id: string): Promise<string> {
    const p = await principalById(this.d.db, id);
    if (!p) throw new Error(`No principal ${id}`);
    return p.ref;
  }

  /** The live reports of `id` (handle, kind) and, of the ephemeral ones, those working or waiting. */
  private async liveReports(
    tx: Exec,
    id: string,
  ): Promise<{ id: string; kind: string; handle: string; working: boolean }[]> {
    const rows = await tx
      .select({ id: schema.agents.id, kind: schema.agents.kind, status: schema.agents.status })
      .from(schema.agents)
      .where(and(eq(schema.agents.reportsTo, id), liveAgent));
    // Live reports of an agent: never a Chief of Staff (it reports to a human), so the system's read shows no more.
    const handles = await principalsByIds(
      tx,
      rows.map((r) => r.id),
      SYSTEM,
    );
    return rows
      .map((r) => {
        // Only a spawned agent's work is lost with it (a session's are counted by its own archive).
        const status = r.kind === "ephemeral" ? this.d.runtimes.statusOf(r) : undefined;
        return {
          id: r.id,
          kind: r.kind,
          handle: handles.get(r.id)?.handle ?? "",
          working: status === "working" || status === "waiting",
        };
      })
      .sort((a, b) => (a.handle < b.handle ? -1 : a.handle > b.handle ? 1 : 0));
  }

  /** Today's `has_reports` refusals: a live spawned agent, then any other live report that isn't a session. */
  private async refuseReports(id: string, live: { kind: string; handle: string }[]): Promise<void> {
    const spawned = live.filter((r) => r.kind === "ephemeral").map((r) => r.handle);
    if (spawned.length)
      throw new ApiError(409, "has_reports", spawnedMessage(await this.handleOfId(id), spawned), {
        reports: spawned,
      });
    const reports = live.filter((r) => r.kind !== "session").map((r) => r.handle);
    if (reports.length)
      throw new ApiError(409, "has_reports", reportsMessage(reports), { reports });
  }

  /**
   * B3 §8.1, one agent: the checks against what would end with it, the confirm, the cascade (a parent's sessions, each
   * by this path) or a session's spawned agents terminated, then the archive under the row lock, the stop, the notices,
   * and for a session its tasks to the parent and the `session_ended` row. A refusal before the cascade archives nothing.
   */
  private async archiveRow(
    row: AgentRow,
    by: Archiver,
    o: { confirm: boolean; withParent: boolean; idle?: boolean; stopLimit?: ArchiveStopLimit },
  ): Promise<boolean> {
    const { db, runtimes } = this.d;
    /** One for all its sessions: their workloads' stops hold up this agent's own archive no longer than one would. */
    const sessionStops = archiveStopLimit();
    const isSession = row.kind === "session";
    let before: Awaited<ReturnType<AgentService["snapshot"]>> | undefined;
    /** What the confirm covered: the sessions and working spawned agents of the first read. */
    let confirmed: Set<string> | undefined;
    /** What the end moved to the parent and cancelled (a session ended on its own, not with its parent). */
    let moved: Awaited<ReturnType<typeof moveToParent>> = { moved: [], cancelled: [] };
    for (let attempt = 0; ; attempt++) {
      // Read first, outside any lock: nothing ends before every refusal has had its say.
      const live = await this.liveReports(db, row.id);
      const sessions = isSession ? [] : live.filter((r) => r.kind === "session");
      const spawned = isSession ? live.filter((r) => r.kind === "ephemeral") : [];
      if (!isSession) await this.refuseReports(row.id, live);
      // A session's own reports are only spawned agents (Q76): anything else still refuses.
      else
        await this.refuseReports(
          row.id,
          live.filter((r) => r.kind !== "ephemeral"),
        );
      const sessionKids = new Map<string, { id: string; handle: string; working: boolean }[]>();
      for (const b of sessions)
        sessionKids.set(
          b.id,
          (await this.liveReports(db, b.id)).filter((r) => r.kind === "ephemeral"),
        );
      const working = [
        ...spawned.filter((r) => r.working),
        ...[...sessionKids.values()].flat().filter((r) => r.working),
      ].map((r) => r.handle);
      // Brownie's idle end (Q113) never ends a spawned agent at work: the session stays, for a later sweep.
      if (o.idle && working.length > 0) return false;
      const ending = [...sessions.map((b) => b.handle), ...working];
      if (o.confirm && !confirmed) confirmed = new Set(ending);
      // A retry ("again") that found more to end than the confirm covered asks again rather than ending it unconfirmed.
      const unconfirmed = !o.confirm || ending.some((h) => !confirmed?.has(h));
      if (unconfirmed && ending.length > 0)
        throw await this.confirmRequired(
          by,
          row.id,
          sessions.map((b) => b.handle),
          working,
        );
      // The parent cascade (Q6): each live session by this same path, archived by the parent's archiver. Not atomic: a
      // failure part-way leaves the sessions archived so far archived and the parent live; a retry archives the rest
      // (an archived session is skipped) and then the parent, so it converges.
      for (const b of sessions) {
        const [sessionRow] = await db
          .select()
          .from(schema.agents)
          .where(eq(schema.agents.id, b.id));
        if (sessionRow && !sessionRow.archivedAt)
          await this.archiveRow(sessionRow, by, {
            confirm: true,
            withParent: true,
            stopLimit: sessionStops,
          });
      }
      // A session's spawned agents end with it (§8.4), Brownie as the actor, before the session is archived. The idle
      // end reads their status once more right before: one that started working since is never ended unconfirmed.
      if (
        o.idle &&
        (await this.liveReports(db, row.id)).some((r) => r.kind === "ephemeral" && r.working)
      )
        return false;
      for (const c of spawned) await this.d.ending?.terminate(c.id);
      // S7 §5.7: the row lock first (`FOR NO KEY UPDATE`, never `FOR UPDATE`), then the live reports in the same
      // transaction, so a spawn or a session committing in between can't leave an archived agent a live one.
      const done = await db.transaction(async (tx) => {
        // A session's own end (not its parent's cascade) moves its pending rows to the parent: the parent and the
        // session rows are locked together, in one statement ordered by id, as a send locks them (`lockForDelivery`).
        const lockIds = isSession && !o.withParent ? [row.id, row.reportsTo] : [row.id];
        const lockedRows = await tx
          .select({ id: schema.agents.id, archivedAt: schema.agents.archivedAt })
          .from(schema.agents)
          .where(inArray(schema.agents.id, lockIds))
          .orderBy(schema.agents.id)
          .for("no key update");
        const locked = lockedRows.find((l) => l.id === row.id);
        // A concurrent archive committed while this one waited on the lock: it wrote the peer events.
        if (locked?.archivedAt) return "already" as const;
        const now = await this.liveReports(tx, row.id);
        if (isSession) {
          await this.refuseReports(
            row.id,
            now.filter((r) => r.kind !== "ephemeral"),
          );
          // Spawned since the read: end them too, then try again.
          if (now.length) return "again" as const;
        } else {
          await this.refuseReports(row.id, now);
          // A session was started since the read: archive it too, then try again.
          if (now.length) return "again" as const;
        }
        const snap = await this.snapshot(row.id, tx);
        await tx
          .update(schema.agents)
          .set({
            archivedAt: new Date(),
            archivedBy: by?.principalId ?? null,
            archivedWithParent: o.withParent,
          })
          .where(eq(schema.agents.id, row.id));
        if (isSession && !o.withParent) moved = await moveToParent(tx, row.id, row.reportsTo);
        // Spec §9.7 (U3): its open form requests are withdrawn with it, after its row lock (agent rows before requests).
        await this.d.forms?.withdrawFor(tx, row.id, by?.principalId ?? null);
        await this.d.inbox?.changedForHoldsOf(tx, row.id);
        return snap;
      });
      if (done === "already") return false;
      if (done !== "again") {
        before = done;
        break;
      }
      if (attempt >= 2)
        throw new ApiError(
          409,
          "archive_conflict",
          "The agent changed while it was being archived; try again.",
        );
    }
    // Spec §7.3: an archived agent keeps no entry, in its folder, its reports' folders or /shared. All of them wait until
    // it has stopped, or 15 s: its mount sends its last writes while it stops. Set up first, so no later step can lose it.
    // Not awaited: a drive that doesn't answer never holds up the end. What fails is retried.
    let stopped = (_: boolean) => {};
    if (!isSession)
      this.d.acl?.attemptOnceStopped(
        row.id,
        orgChangeJobs(row.id, { reports: true, shared: true }),
        new Promise((resolve) => {
          stopped = resolve;
        }),
      );
    const actor = by?.actor;
    const rt = await runtimes.get(row.id);
    // Only this agent's process stops (B1): a session's parent shares its workspace and keeps running.
    rt?.markArchived(actor ? actorMention(actor) : "@brownie", o.stopLimit);
    // Before the stop (up to ~13 s): the rows moved to the parent must not be handed to this runtime meanwhile.
    rt?.dropQueuedRows([...moved.moved.map((m) => m.id), ...moved.cancelled]);
    if (!(await this.stopArchived(row.id, rt, "Stopping an archived agent failed"))) stopped(false);
    // Not awaited: the workload's stop may outlast the archive. An agent that isn't loaded runs nothing.
    else if (rt) void rt.archivedAndStopped().then(stopped, () => stopped(false));
    else stopped(true);
    await runtimes.refresh(row.id);
    // The exit of the stopped process put back to pending what it had written before session_started (never read:
    // the move above left it, as the session might have read it). The process is gone now, so it moves like the rest.
    if (isSession && !o.withParent) moved = await this.sweepLate(row, moved);
    await this.handOffMoved(row, moved.moved);
    await this.peerEvents(
      row.id,
      {
        kind: "left",
        reason: "archived",
        ...(actor ? this.byOf(actor) : { by: "@brownie" }),
      },
      before,
    );
    // Not awaited: the frame carries the avatar, which is read from the drive. It never rejects.
    void this.d.publishPrincipal(row.id);
    const ref = await this.refOfId(row.id);
    if (actor) await this.orgAction(actor, "agent_archived", ref);
    if (isSession && this.d.ending) {
      // Q69, Q114: after the commit, its open tasks go to the parent, the parent as the actor.
      try {
        await this.d.ending.reassignTasks(row.id, row.reportsTo);
      } catch (err) {
        this.d.log.error({ err, agent: row.id }, "Handing an archived session's tasks back failed");
      }
      await this.d.ending.recordEnded(row.id, row.reportsTo, by ? endedActor(by) : null);
    }
    return true;
  }

  /**
   * An archived agent's process stops, then its workload, also when no process ran. Never throws: a failure is logged.
   * Answers whether both stops could be asked for (`archivedAndStopped` says how the workload's went).
   */
  private async stopArchived(
    agent: string,
    rt: AgentRuntime | undefined,
    failed: string,
  ): Promise<boolean> {
    let ok = true;
    try {
      await rt?.stop({ graceMs: 3000, termWaitMs: 10_000 });
    } catch (err) {
      ok = false;
      this.d.log.error({ err, agent }, failed);
    }
    try {
      await rt?.stopArchivedWorkload();
    } catch (err) {
      ok = false;
      this.d.log.error({ err, agent }, failed);
    }
    return ok;
  }

  /** After the stop: what the exit put back to pending moves to the parent too. A failure is logged, the rest stands. */
  private async sweepLate(
    row: AgentRow,
    moved: Awaited<ReturnType<typeof moveToParent>>,
  ): Promise<Awaited<ReturnType<typeof moveToParent>>> {
    try {
      const late = await this.d.db.transaction(async (tx) => {
        await tx
          .select({ id: schema.agents.id })
          .from(schema.agents)
          .where(inArray(schema.agents.id, [row.id, row.reportsTo]))
          .orderBy(schema.agents.id)
          .for("no key update");
        return moveToParent(tx, row.id, row.reportsTo);
      });
      return {
        moved: [...moved.moved, ...late.moved],
        cancelled: [...moved.cancelled, ...late.cancelled],
      };
    } catch (err) {
      this.d.log.error(
        { err, agent: row.id },
        "Moving an ended session's re-pended messages failed",
      );
      return moved;
    }
  }

  /**
   * Spec §6.4: a restored ex-main whose conversation can't be resumed is ended again, as it was: the same `archived_at`
   * (its `was_main_until`) and `archived_by` (who ended it; a restore leaves it), its error kept. No cascade and no notes
   * (it never became a session of its own). What was sent to it meanwhile moves to its agent, as an End moves it (Task
   * 4.6): the rows and the parent locked together, handed over after the commit.
   */
  async rearchiveExMain(id: string): Promise<void> {
    const { db, runtimes } = this.d;
    const [row] = await db.select().from(schema.agents).where(eq(schema.agents.id, id));
    if (row?.kind !== "session" || !row.wasMainUntil || row.archivedAt) return;
    // Read before the commit, so the runtime's mark and the queue drop stay together: the runtime's `archivedBy` is a mention: the one who ended it stays the ender, not Brownie.
    const ender = row.archivedBy ? await principalById(this.d.db, row.archivedBy) : undefined;
    let moved: Awaited<ReturnType<typeof moveToParent>> = { moved: [], cancelled: [] };
    // Child-then-parent lock order, as unarchive's: it can deadlock with it, retried once like it (`moved` is reassigned).
    const done = await withDeadlockRetry(
      () =>
        db.transaction(async (tx) => {
          const locked = await tx
            .select({ id: schema.agents.id, archivedAt: schema.agents.archivedAt })
            .from(schema.agents)
            .where(inArray(schema.agents.id, [row.id, row.reportsTo]))
            .orderBy(schema.agents.id)
            .for("no key update");
          if (locked.find((l) => l.id === row.id)?.archivedAt) return false;
          await tx
            .update(schema.agents)
            // The column itself: a JS date would cut its microseconds, and the Chat windows compare them.
            .set({ archivedAt: sql`${schema.agents.wasMainUntil}` })
            .where(eq(schema.agents.id, row.id));
          moved = await moveToParent(tx, row.id, row.reportsTo);
          return true;
        }),
      () =>
        new ApiError(
          409,
          "unarchive_conflict",
          "Another change to this agent is in progress. Try again.",
        ),
    );
    if (!done) return;
    const rt = await runtimes.get(row.id);
    rt?.markArchived(ender ? agentMentionOf(ender) : undefined);
    rt?.dropQueuedRows([...moved.moved.map((m) => m.id), ...moved.cancelled]);
    await this.stopArchived(row.id, rt, "Stopping a failed ex-main restore failed");
    await runtimes.refresh(row.id);
    moved = await this.sweepLate(row, moved);
    await this.handOffMoved(row, moved.moved);
    // Not awaited, as in `archiveRow`.
    void this.d.publishPrincipal(row.id);
  }

  /**
   * After the commit of a session's end: the parent is told (a running one reads the rows in its next batch, a
   * hibernated one is woken, as for any new row) and each human who wrote a moved row has their chats with the session and
   * the parent refreshed. Never throws: the rows are committed, pending for the parent's next wake or boot.
   */
  private async handOffMoved(
    row: AgentRow,
    moved: { id: string; fromId: string | null }[],
  ): Promise<void> {
    if (!moved.length) return;
    try {
      await this.d.runtimes.refresh(row.reportsTo);
      const senders = [...new Set(moved.flatMap((m) => (m.fromId ? [m.fromId] : [])))];
      const humans = senders.length
        ? await this.d.db
            .select({ id: schema.users.id })
            .from(schema.users)
            .where(inArray(schema.users.id, senders))
        : [];
      const people = new Set(humans.map((h) => h.id));
      await this.d.ending?.handOffMoved(
        moved.map((m) => ({
          id: m.id,
          sender: m.fromId && people.has(m.fromId) ? ("human" as const) : ("agent" as const),
        })),
      );
      const refs = [await this.refOfId(row.id), await this.refOfId(row.reportsTo)];
      for (const h of humans)
        for (const agent of refs) this.d.bus.publishToUser(h.id, { type: "chat_changed", agent });
    } catch (err) {
      this.d.log.error(
        { err, agent: row.id },
        "Handing an ended session's messages to its parent failed",
      );
    }
  }

  /**
   * 409 `confirm_required` (Q61): what would end with the agent. A human gets the lists to confirm; an agent the same as
   * a sentence that says to call again with `confirm: true` (the CPO's copy).
   */
  private async confirmRequired(
    by: Archiver,
    id: string,
    sessions: string[],
    working: string[],
  ): Promise<ApiError> {
    const at = (hs: string[]) => hs.map((h) => `@${h}`).join(", ");
    const parts = [
      ...(sessions.length ? [`sessions ${at(sessions)}`] : []),
      ...(working.length ? [`working spawned agents ${at(working)}`] : []),
    ];
    const text = `Archiving @${await this.handleOfId(id)} also ends: ${parts.join("; ")}. Call archive_agent again with confirm: true to archive them all.`;
    if (by?.actor.kind === "agent") return new OrgRefusedError(text);
    return new ApiError(409, "confirm_required", text, { sessions, working });
  }

  /**
   * Unarchives an agent. A human or a Chief of Staff may unarchive any agent but a Chief of Staff (only a human may);
   * any other agent only its own sessions (B3 §8.2). A session whose parent is archived is refused (`parent_archived`,
   * Q60); a restored session wakes with `unarchived` in its own session, its first input the `session_restored` notice.
   */
  async unarchive(ref: string, actor: Actor): Promise<AgentSummary> {
    const { db, runtimes } = this.d;
    const viewer = await viewerOfActor(db, actor);
    const row = await this.rowByRef(ref, viewer);
    if (!actsAsHuman(actor) && row.chiefOfStaff)
      throw new OrgRefusedError(
        `Only a human can unarchive @${await this.handleOfId(row.id)}: it is a Chief of Staff.`,
      );
    const isSession = row.kind === "session";
    const isExMain = isSession && row.wasMainUntil !== null;
    // A Chief of Staff's ended conversation stays its owner's to read: it is never restored (its Restore is hidden).
    if (isExMain && row.archivedAt) {
      const [m] = await db
        .select({ chiefOfStaff: schema.agents.chiefOfStaff })
        .from(schema.agents)
        .where(eq(schema.agents.id, row.reportsTo));
      if (m?.chiefOfStaff)
        throw new ApiError(
          409,
          "ex_main_chief_of_staff",
          "A Chief of Staff's ended conversation can't be restored.",
        );
    }
    const own = actor.kind === "agent" && isSession && actor.id === row.reportsTo;
    if (actor.kind === "agent" && !own && !(await this.isChief(actor.id)))
      throw new OrgRefusedError(
        `You can restore only your own sessions. Ask a human to restore @${await this.handleOfId(row.id)}.`,
      );
    // As for the archive: a session's local-runtime rule reads its parent's config, and its parent's own act isn't that
    // rule's.
    if (!own)
      await this.assertAgentSandboxed(actor, isSession ? await this.refOfId(row.reportsTo) : ref);
    this.assertPersistent(row);
    if (!row.archivedAt) return this.summary(ref, viewer);
    // S9 §10.1: the agent row `FOR NO KEY UPDATE` first, then its schedules (agents before schedules). The manager
    // check is inside the lock too, and a concurrent unarchive that lost the race changes nothing and emits nothing.
    let archivedAt: Date | undefined;
    // A manager scheduling to its archived report locks agents in id order, so this child-then-parent order can deadlock
    // with it: retried once like the schedule side. The body is DB work only (`archivedAt` is reassigned on a retry);
    // every notice, wake and action row follows the commit.
    const changed = await withDeadlockRetry(
      () =>
        db.transaction(async (tx) => {
          const [locked] = await tx
            .select({
              archivedAt: schema.agents.archivedAt,
              reportsTo: schema.agents.reportsTo,
              chiefOfStaff: schema.agents.chiefOfStaff,
              deletedAt: schema.agents.deletedAt,
            })
            .from(schema.agents)
            .where(eq(schema.agents.id, row.id))
            .for("no key update");
          // B3 §8.5: deleted since the read above, it is gone.
          if (locked?.deletedAt) throw this.notFound();
          if (!locked?.archivedAt) return false;
          archivedAt = locked.archivedAt;
          // A human may have made it a Chief of Staff since the read above.
          if (!actsAsHuman(actor) && locked.chiefOfStaff)
            throw new OrgRefusedError(
              `Only a human can unarchive @${await this.handleOfId(row.id)}: it is a Chief of Staff.`,
            );
          if (locked.reportsTo) {
            // `FOR SHARE`, after the agent's own row: a parent's archive in flight (its row `FOR NO KEY UPDATE`) commits
            // first and is read here, or waits for this restore and then sees the session among its live reports.
            const [m] = await tx
              .select()
              .from(schema.agents)
              .where(eq(schema.agents.id, locked.reportsTo))
              .for("share");
            // Q60: a session's manager never changes, so the way back is its parent's restore.
            const parent = m?.archivedAt && isSession ? await principalById(tx, m.id) : undefined;
            if (parent)
              throw new ApiError(
                409,
                "parent_archived",
                `Restore ${agentMentionOf(parent)} first.`,
                {
                  parentRef: parent.ref,
                },
              );
            if (m?.archivedAt)
              throw new ApiError(
                409,
                "manager_archived",
                `Its manager @${await this.handleOfId(m.id)} is archived. Change its manager first.`,
              );
          }
          await tx
            .update(schema.agents)
            // An ex-main keeps `archived_by` on purpose: readers check `archivedAt` first, and a failed resume ends it again
            // as it was (`rearchiveExMain`).
            .set({
              archivedAt: null,
              ...(isExMain ? {} : { archivedBy: null }),
              archivedWithParent: false,
            })
            .where(eq(schema.agents.id, row.id));
          await this.d.scheduling?.recomputeForTarget(tx, row.id);
          return true;
        }),
      () =>
        new ApiError(
          409,
          "unarchive_conflict",
          "Another change to this agent is in progress. Try again.",
        ),
    );
    if (!changed) return this.summary(ref, viewer);
    await runtimes.refresh(row.id);
    // After the refresh: a firing in the millisecond before it reaches a runtime that still thinks the agent is
    // archived and is rejected (accepted, spec §10.1).
    this.d.scheduling?.changed();
    // B3 §8.2: a session resumes its own session at once, told how long it was away. Restoring a parent restores none of
    // its sessions.
    if (isSession && archivedAt) {
      const away = Date.now() - archivedAt.getTime();
      try {
        // An ex-main was never loaded (it was created ended): its restore loads it.
        const rt = isExMain ? await runtimes.load(row.id) : await runtimes.get(row.id);
        await rt?.restored(notices.sessionRestored(away));
      } catch (err) {
        this.d.log.error({ err, agent: row.id }, "Waking a restored session failed");
      }
    }
    let restoredBy: SessionRestorer | undefined;
    if (isSession) {
      // The restorer's name is a note's garnish: a failed lookup leaves the note unnamed, never fails the unarchive.
      try {
        restoredBy = await this.restorerOf(actor, viewer, row.reportsTo);
      } catch (err) {
        this.d.log.error({ err, agent: row.id }, "Looking up who restored a session failed");
      }
    }
    await this.peerEvents(
      row.id,
      isSession ? { kind: "restored", restoredBy } : { kind: "joined", ...this.byOf(actor) },
      noPeers,
    );
    if (!isSession)
      await this.d.acl?.attempt(orgChangeJobs(row.id, { reports: true, shared: true }));
    await this.d.publishPrincipal(row.id);
    await this.orgAction(actor, "agent_unarchived", ref);
    const by = actor.kind === "agent" ? actor.id : viewer.kind === "human" ? viewer.userId : null;
    if (isSession && by)
      await this.d.ending?.recordRestored(row.id, row.reportsTo, { kind: actor.kind, id: by });
    return this.summary(ref, viewer);
  }

  /**
   * B3 §8.5 (Q112): a human deletes an archived session. Its own data goes: its turns, session events, the messages
   * addressed to it (its chat messages to people are marked read), its loop holds (with the rows still held in them, which reached nobody), handoff and form requests,
   * and its files (`Workspace.removeSessionFiles`: its per-process dir with its snapshot, its key file). Every row others
   * hold stays, attributed to it. Its `agents` and `principals` rows stay as a tombstone: `deleted_at` set and the handle
   * `~<ref>` (freed for a new session; the ref stays, so old mentions resolve) in one transaction, under the owner's
   * workspace lock. The shared workspace is never touched.
   */
  async deleteSession(ref: string, actor: Actor): Promise<void> {
    const { db } = this.d;
    if (actor.kind !== "human")
      throw new ApiError(409, "human_only", "Only a person can delete a session.");
    const row = await this.rowByRef(ref, await viewerOfActor(db, actor));
    if (row.kind !== "session")
      throw new ApiError(409, "not_a_session", "Only a session can be deleted.");
    if (!row.archivedAt) throw notArchived();
    const owner = await ownerRef(db, row);
    await this.d.workspace.lock.run(owner, async () => {
      const outcome = await db.transaction(async (tx) => {
        const [locked] = await tx
          .select({ archivedAt: schema.agents.archivedAt, deletedAt: schema.agents.deletedAt })
          .from(schema.agents)
          .where(eq(schema.agents.id, row.id))
          .for("no key update");
        if (!locked || locked.deletedAt) return "gone" as const;
        // Restored since the read above.
        if (!locked.archivedAt) return "live" as const;
        await deleteSessionRows(tx, row.id);
        await tx
          .update(schema.agents)
          .set({ deletedAt: new Date() })
          .where(eq(schema.agents.id, row.id));
        await tx
          .update(schema.principals)
          .set({ handle: `~${ref}` })
          .where(eq(schema.principals.id, row.id));
        return "deleted" as const;
      });
      if (outcome === "gone") throw this.notFound();
      if (outcome === "live") throw notArchived();
      // After the commit: the session is gone for every reader, so a file that can't go is logged, never a failed delete.
      try {
        await this.d.workspace.removeSessionFiles(owner, ref);
      } catch (err) {
        this.d.log.error({ err, agent: row.id }, "Removing a deleted session's files failed");
      }
    });
    await this.d.runtimes.refresh(row.id);
    await this.d.publishPrincipal(row.id);
  }
}
