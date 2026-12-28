import { randomUUID } from "node:crypto";
import type { MessageRow, RuntimeJournal } from "@brownie/db";
import {
  type AgentRuntimeSpec,
  type BatchRow,
  type BrownieMessage,
  type ExitInfo,
  type ForkCheck,
  type ForkFrom,
  type ForkPoint,
  groupEnvelopes,
  type HarnessProcess,
  type LiveEvent,
  neutraliseEnvelopeTags,
  ProcessNotRunningError,
} from "@brownie/harness";
import {
  type AgentStatus,
  type AgentStatusFrame,
  type AnyEvent,
  type Background,
  BROWSER_TURNED_OFF,
  type ConfigDoc,
  type ConfigSnapshot,
  CREDENTIAL_CHANGED,
  type DockerInsideState,
  describeChanges,
  type Envelope,
  type ErrorKind,
  errorKindSchema,
  type FactCode,
  formatOffsetIso,
  type HandbackReason,
  type HandoffLive,
  type HarnessEvent,
  type HarnessHookPayload,
  type HarnessId,
  isBrowserProxyChange,
  isFactRow,
  isSignInKind,
  type LiveCron as LiveCronView,
  type LiveFrame,
  type MessageKind,
  type PausingFor,
  type QueueItem,
  type SessionEvent,
  type SignInKind,
  type SysboxSupport,
  signInLostNotice,
  signInLostTitle,
  statusOf,
  type TakeoverLive,
  taskKey,
  teamZoneDefault,
} from "@brownie/shared";
import { type MentionPrincipal, mentionOf, renderMentions } from "@brownie/shared/mentions";
import {
  type BrowserPort,
  type BrowserStartProblem,
  type BrowserState,
  browserErrorCode,
} from "../browser/manager.ts";
import type { SignInLost } from "../credentials/sign-in-lost.ts";
import type { AgyCustomizationKind, HarnessRegistry } from "../harnesses/types.ts";
import type { AgentTokens } from "../mcp/tokens.ts";
import { type FactDetail, type Forward, factFor } from "../messaging/forwarder.ts";
import { peerLeftOf } from "../messaging/peer-body.ts";
import type { AgentRecord } from "../principals/principal-store.ts";
import { redactOutput } from "../redact.ts";
import { ImageMissingError } from "../runners/isolation/docker/agent-container.ts";
import type { DockerInsideMode } from "../runners/isolation/docker/container-spec.ts";
import type { RunnerRegistry } from "../runners/registry.ts";
import type {
  IsolationCapabilities,
  Runner,
  StopResult,
  Workload,
  WorkloadRef,
} from "../runners/types.ts";
import { dockerStartError } from "../runtime/docker/errors.ts";
import { TTL_MS as SYSBOX_TTL_MS, type SysboxPort } from "../runtime/docker/sysbox.ts";
import { WorkspaceHosts } from "../runtime/workspace-host.ts";
import type { SlotPort, WakeReason } from "../supervisor/slots.ts";
import type { ImageOnRunner } from "../supervisor/supervisor.ts";
import type { HandoffPort, OpenHandoff } from "../viewports/handoffs.ts";
import { withTimeout } from "../with-timeout.ts";
import { WorkspaceError } from "../workspace/errors.ts";
import { BackgroundTasks } from "./background-tasks.ts";
import type { Effective } from "./config-resolver.ts";
import {
  AgentArchivedError,
  AgentStartError,
  AgentTerminatedError,
  CommandsUnsupportedError,
  CompactingError,
  forSpawnedAgent,
  MovePendingError,
  NoOpenTurnError,
  RecoveryRefusedError,
  SelfCommandPendingError,
  SignInLostStartError,
  type StartFix,
  StopCronsError,
  type TakeoverBackgroundTask,
  TakeoverRefusedError,
} from "./errors.ts";
import type { EventBus } from "./event-bus.ts";
import type { EventStore, PendingRow, Tx } from "./event-store.ts";
import { movedDefaultTag } from "./image-tag.ts";
import { liveCredentialId } from "./live-credential.ts";
import { type LiveFrameBody, LiveState } from "./live-state.ts";
import {
  AgentEndedError,
  AlreadyDeliveredError,
  assertSender,
  NotSenderError,
} from "./message-cancel.ts";
import { boundedHandbackNote, type NoticeType, notices, SESSION_PROOF_NOTICES } from "./notices.ts";
import { SerialQueue } from "./serial-queue.ts";
import { checkServerAddress, type PreparedSpec, type PrepareStart } from "./start.ts";
import type { TakeoverEnded, TakeoverState } from "./takeover.ts";
import { workspaceOwner } from "./workspace-owner.ts";

export interface RuntimeLog {
  debug(obj: object, msg: string): void;
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export interface RuntimeDeps {
  agent: AgentRecord;
  /**
   * The Browser setting (agent.yaml's `browser.enabled`, read at load; `AgentConfigStore.browserOf`): what `live.browser`
   * follows until a start or a config change says otherwise. Unknown when absent.
   */
  browserOn?: boolean;
  /**
   * The Docker inside setting (agent.yaml's `docker.enabled`), read at load (`AgentConfigStore.dockerOf`): what the
   * status shows until a start. Unknown when absent.
   */
  dockerOn?: boolean;
  /**
   * T-11 ruling §3: the host's Sysbox reading, for a Docker agent with no start yet. Absent: such an agent reads null
   * until a start.
   */
  sysbox?: SysboxPort;
  store: EventStore;
  /**
   * Viewport spec §6 (D38): the open handoff request, read when the runtime loads (the row is the one truth), and
   * resolved by a hand-back, archive and terminate.
   */
  handoffs?: HandoffPort;
  /**
   * The built-in browser's hooks (browser spec §4.2, §4.6, §6.5): reevaluated on every exit, a takeover's end and a
   * handoff change; cut and restored with a takeover; removed on archive and terminate. Fire and forget (`cut` and
   * `restore` are synchronous and in memory): the runtime never waits on Docker inside its jobs.
   */
  browser?: BrowserPort;
  bus: EventBus;
  /** The adapters: the driver, the binary paths and the resume check come from `harnesses.get(spec.harness.id)`. */
  harnesses: HarnessRegistry;
  /** Builds the spec for a process start. It takes the agent's ref lock itself: never call it while holding that lock. */
  prepareStart: PrepareStart;
  /**
   * Runners spec §6.6: a runner change is a restart that moves. Every start runs this first, before its token is minted
   * (a move revokes the agent's tokens): it moves the workspace when agent.yaml names another runner than the runner of
   * record. A throw fails the start. Absent: nothing moves (a test).
   */
  moveOnStart?: (agent: AgentRecord) => Promise<void>;
  /**
   * Runners spec §10.3: what the server knows of a ChatGPT sign-in when Codex fails on it, and the account's Inbox
   * item once it is lost; a refresh failure Codex reports is weighed against the account file (`confirm`). Absent: a
   * ChatGPT auth failure is classified from the stream alone, nothing is marked lost, and no item is raised.
   */
  signInLost?: Pick<SignInLost, "stateOf" | "raise" | "confirm">;
  /** Per-launch agent tokens (spec §5.2): minted before each start, revoked when that process exits. */
  tokens: Pick<AgentTokens, "mint" | "revoke">;
  log: RuntimeLog;
  holdTimeoutMs?: number;
  /** The Supervisor's slot port (spec §5.2), which also owns the credential pauses (§7). */
  slots: SlotPort;
  /**
   * The live runners (runners spec §5.2): a start runs on the runner `prepareStart` resolved, and every cleanup goes
   * through a runner's isolation: the one the last process ran on, else the one the journal recorded at its start,
   * else (nothing says) every runner, each idempotent. Absent: a cleanup with no process of this server does nothing.
   * The runner of record's status says whether it is turned off (`runnerOff`).
   */
  runners?: Pick<RunnerRegistry, "byId" | "all" | "get" | "status">;
  /**
   * The runner of record (agent.yaml's `runner`, read at load): the status reads whether it is turned off, and its
   * capabilities (image, clock, Docker inside) until a process starts. Never what a cleanup follows.
   */
  runner?: string;
  /**
   * The live processes of each workspace (B1), the one handle `prepareStart` and the isolations share: a start's place
   * is taken by `prepareStart`, and given back here when no process launched. Absent: the runtime keeps its own.
   */
  hosts?: WorkspaceHosts;
  /**
   * This server's id, read at each start for the server-address check (runners spec §9.3): `bwn status --server-id`
   * as the agent in the ready workload, before the harness. Absent (a test with no listener to reach): no check.
   */
  serverId?: () => Promise<string>;
  /** A workload's ensure found its image gone after the pull check: the next wake checks and pulls again. */
  onImageMissing?: (image: ImageOnRunner) => void;
  /**
   * S10 §8.2: the team default warm window in minutes, read live, for a started config that inherits `warmWindowMinutes`
   * (70 when absent); `settingsChanged()` re-arms an armed warm timer on a change.
   */
  defaultWarmWindowMinutes?: () => number;
  /**
   * S6 §9.1: persists one forwarded item (the Router: a report's fact to its manager). Awaited inside the report's job: a failed insert is a failed event
   * write (§16). Only the hand-off to the manager is deferred. Tests that don't look at it pass `noForward`.
   */
  forward: (f: Forward) => Promise<void>;
  /**
   * B2 §7.5 step 5: reads a forked session's own session file once, after its first turn, and says whether anything of
   * another session follows the anchor. Absent: no check (tests that don't look at it).
   */
  forkGuard?: (i: {
    agent: AgentRecord;
    harness: HarnessId;
    sessionId: string;
    anchor: string;
    sourceId?: string;
  }) => Promise<ForkCheck>;
  /**
   * A From-main session's fork when its start finds none pending (lost to a server restart): the kept snapshot's, as a
   * Restart's re-fork takes it. Absent or undefined: the start fails `FORK_LOST`.
   */
  keptFork?: (agentId: string) => Promise<ForkFrom | undefined>;
  /**
   * Start over (spec §6.2 steps 1 and 2): moves main's broken conversation to an ended session and returns that
   * session's row (the SessionService side's `moveToEndedSession`). `skipFile`: the process didn't exit, so its file
   * isn't moved. Absent: Start over refuses (tests that don't look at it).
   */
  moveToEndedSession?: (
    main: AgentRecord,
    by: { id: string; mention: string },
    opts?: { skipFile?: boolean },
  ) => Promise<{ ex: AgentRecord; marker: SessionEvent }>;
  /**
   * A restored ex-main (a session with `wasMainUntil`) failed to resume its conversation (`resume` or
   * `resume_unrecoverable`): the server ends it again (`AgentService.rearchiveExMain`). Absent: it stays errored.
   */
  onExMainResumeFailed?: (agentId: string) => Promise<void>;
}

/** B2 Q90: the session's start refusal when it has no session of its own and no fork to take. */
export const FORK_LOST =
  "This session has no session and no fork to start from. Restart it to fork the parent's session again.";
/** Spec §7.5 step 5 (D49). */
export const FORK_CARRIED = "The fork carried the parent's in-flight turn.";
/** D60 (the CPO's copy): "Start a new session" on a session. */
export const SESSION_RESET_REFUSED =
  "A session can't start over. To start fresh, end it and start a new session.";

/** The local part of `runtime_journal` (spec §12). */
export type ProcessPart = Required<Pick<RuntimeJournal, "proc" | "descendants">>;

/**
 * Within one process lifetime the journaled descendants are a union (spec §12): a process reparented away from Claude
 * (`nohup x &` from a shell that then exited) drops out of the next `ps` walk but must still be reaped. Keyed by pid:
 * a new start time for the same pid replaces the old entry. Every signal is still start-time verified.
 */
export function mergeSnapshot(prev: ProcessPart | undefined, snap: ProcessPart): ProcessPart {
  if (!prev || prev.proc.pid !== snap.proc.pid || prev.proc.start !== snap.proc.start) return snap;
  const byPid = new Map(prev.descendants.map((d) => [d.pid, d]));
  for (const d of snap.descendants) byPid.set(d.pid, d);
  return { proc: snap.proc, descendants: [...byPid.values()] };
}

/**
 * Runners spec §10.3, T-23 spec §16 M6: the agent's quiet notice row for a lost sign-in of `kind`; it links to Settings →
 * Credentials.
 */
function signInLostRow(harness: HarnessId, kind: SignInKind, credential: string) {
  return {
    type: "notice" as const,
    harness,
    nativeType: signInLostNotice(kind),
    text: `${signInLostTitle(kind, credential)}, sign in again`,
    level: "warning" as const,
  };
}

/** The harness a sign-in of `kind` runs. */
const HARNESS_OF_SIGN_IN: Record<SignInKind, HarnessId> = {
  chatgpt: "codex",
  google: "antigravity",
};

/** The process part with the carried pids added to its descendants (the process's own entry wins on a shared pid). */
function withCarried(
  proc: ProcessPart | undefined,
  carried: ProcessPart["descendants"],
): Partial<ProcessPart> | undefined {
  if (!carried.length) return proc;
  if (!proc) return { descendants: carried };
  const own = new Set(proc.descendants.map((d) => d.pid));
  return {
    proc: proc.proc,
    descendants: [...proc.descendants, ...carried.filter((d) => !own.has(d.pid))],
  };
}

/** What a cleanup did, recorded as a `cleanup` event: a runner isolation's `StopResult`. */
export type CleanupResult = NonNullable<StopResult>;

/** What a crashed process left (spec §9.2 step 3): an open turn, a written batch not yet answered, live tasks/crons. */
type CrashLive = { turnOpen: boolean; batchUnanswered: boolean; lost: LostWork };

export type HibernateReason =
  | "warm_window"
  | "apply_changes"
  | "shutdown"
  | "archived"
  | "crons_stopped"
  // Runners spec §6.6: its spawner's move stops it (the move then takes its workload along); never a crash, no wake.
  | "moved";

/** The live non-ambient tasks and crons a stop would kill (spec §9.4). */
export type LostWork = {
  tasks: { taskId: string; description: string }[];
  crons: { cronId: string; humanSchedule: string }[];
};

/** What the `exited` job must do, recorded when a deliberate stop begins (spec §5.5). */
export type AfterExit =
  // `by`: who stopped its crons (`crons_stopped`), or the spawner whose move stopped it (`moved`, with the `runner` it
  // moves to); recorded when the stop begins, so the row never looks either up later.
  | { kind: "hibernate"; reason: HibernateReason; lost: LostWork; by?: string; runner?: string }
  // Restart and Start a new session: the exit releases the slot and makes the attempt's wake, if one is on.
  | { kind: "restart"; by: string }
  | { kind: "terminate"; by: string } // S7 §8 step 3: its exit removes the container and never wakes
  | { kind: "failed_start" } // S3's stop after a spawn or resume failure
  | { kind: "internal" }; // S3's onJobFailure stop

/**
 * A pending message row (S6 §8): `from` is the envelope sender (`@brownie`, `@scheduler`, else the sender's mention); `about` the subject of a Brownie row; `subject` what
 * the UI needs for a peer event.
 */
type MessageEntry = {
  kind: "message";
  row: MessageRow;
  from: string;
  fromKind: "human" | "agent" | "system";
  /** The sender's `<@ref>` mention (absent for Brownie and the scheduler). */
  fromMention?: string;
  /** A `message` row's recipients as `<@ref>` mentions (the envelope's `to`, rendered when it is written). */
  recipientMentions?: string[];
  /** The subject agent's `<@ref>` mention (the envelope's `about`). */
  about?: string;
  subject?: Subject;
  /** B3 §8.3: the archived session a redirected row was meant for, as a `<@ref>` mention (the envelope's `for`). */
  redirectedFrom?: string;
};
/**
 * I1 §6.3 (D3): a written batch, kept until the turn that consumes it closes. `workingFor` answers from these, so a page
 * knows whose message a turn is working on from the write, long before `turn_started` or the stamp.
 */
type WrittenBatch = {
  ids: string[];
  /** Each row's human sender (`null` for an agent, a schedule, Brownie). */
  senders: Map<string, string | null>;
  writtenAt: string;
  /** The id of each human's first `message` row in the batch. */
  firstIdBySender: Map<string, string>;
  /** The entries written, so a cut restart can put a batch whose turn never started back in the queue (I7 §9.2.1 step 4). */
  entries: MessageEntry[];
};
function writtenBatch(batch: MessageEntry[], writtenAt: string): WrittenBatch {
  const senders = new Map<string, string | null>();
  const firstIdBySender = new Map<string, string>();
  for (const { row, fromKind } of batch) {
    const human = fromKind === "human" ? row.fromId : null;
    senders.set(row.id, human);
    if (row.kind === "message" && human && !firstIdBySender.has(human))
      firstIdBySender.set(human, row.id);
  }
  return { ids: [...senders.keys()], senders, writtenAt, firstIdBySender, entries: batch };
}
/** The human senders of written batches, once each. */
function sendersOf(batches: WrittenBatch[]): string[] {
  const out = new Set<string>();
  for (const b of batches) for (const u of b.senders.values()) if (u) out.add(u);
  return [...out];
}
type CompactEntry = {
  kind: "compact";
  id: string;
  focus?: string;
  by: string;
  /** The human sender; an agent's entry (`send_command`) has none, so nobody can cancel it. */
  userId?: string;
  self?: boolean;
  createdAt: Date;
  clientMessageId?: string;
};
/**
 * I1 §5.1: raw session input (text or a slash command), in memory like a compact. `text` is written as typed, one user
 * line with no envelope; `by` is the sender's handle (`@orlevi`); `userId` is the human sender, the only one who may
 * cancel it (an agent's own entry, `self`, has none).
 */
type RawEntry = {
  kind: "raw";
  id: string;
  text: string;
  userId?: string;
  by: string;
  self?: boolean;
  createdAt: Date;
  clientMessageId?: string;
};
type Entry = MessageEntry | CompactEntry | RawEntry;
/** U3 §13.3: how many written command ids the runtime remembers, so a late Cancel says "already delivered". */
const WRITTEN_RAW_KEPT = 100;
/** U3 §13.3: how many (sender, clientMessageId) dispatches the runtime remembers, so a retry never runs twice. */
const RAW_RETRIES_KEPT = 200;

type Subject = NonNullable<Envelope["subject"]>;

const isNotice = (e: Entry): e is MessageEntry => e.kind === "message" && e.row.kind === "system";
const isReminder = (e: Entry) => e.kind === "message" && e.row.notice === "reminder";
const isPeer = (e: MessageEntry) => e.row.kind === "peer_joined" || e.row.kind === "peer_left";
/**
 * S9 §10.3, I2 §7.3, I9 §4.8: a queued item that never makes an agent wake, stay up or be kept alive by itself
 * (`crons_stopped`: the agent was stopped on purpose; `config_changed`: the change applies at the next start;
 * `report_config_changed` (I7 §8.2): a report's config change is information for a manager, never work;
 * `viewport_tasks_stopped` (viewport spec §5.2): what a failed Stop and take over stopped; `handoff_expired` (browser
 * spec §11, P6): a request nobody answered in 24 hours; `docker_inside_unavailable` (T-11 §6.7, Q7): a start that runs
 * without Docker inside; `project_changed` (projects spec §5): a note about a project; a peer event: the neighborhood
 * changed). It rides along with the next batch that has something else. The one predicate every
 * place that counts a queued item as a reason to act uses.
 */
const isPassive = (e: Entry): boolean =>
  e.kind === "message" &&
  (isPeer(e) ||
    (isFactRow(e.row) && PASSIVE_FACTS.has(e.row.notice as FactCode)) ||
    (e.row.kind === "system" &&
      (e.row.notice === "crons_stopped" ||
        e.row.notice === "config_changed" ||
        e.row.notice === "report_config_changed" ||
        e.row.notice === "viewport_tasks_stopped" ||
        e.row.notice === "browser_tool_missing" ||
        e.row.notice === "browser_unsupported" ||
        e.row.notice === "browser_start_failed" ||
        e.row.notice === "mcp_left_out" ||
        e.row.notice === "home_scrubbed" ||
        e.row.notice === "docker_inside_unavailable" ||
        e.row.notice === "image_updated" ||
        e.row.notice === "project_changed" ||
        e.row.notice === "handoff_expired")));
const kindOf = (row: MessageRow): MessageKind => row.kind as MessageKind;
const byCreated = (a: MessageEntry, b: MessageEntry) =>
  a.row.createdAt.getTime() - b.row.createdAt.getTime() || a.row.id.localeCompare(b.row.id);
/** The facts that never wake their manager: a denial, a failed turn and a recovery are notes that ride along. */
const PASSIVE_FACTS: ReadonlySet<FactCode> = new Set(["denied", "turn_failed", "recovered"]);
/** Viewport spec §5.2: how long a Stop and take over waits for its tasks to stop before it is refused `stop_failed`. */
const STOP_TASK_WAIT_MS = 10_000;

/**
 * The only reasons that wake an errored agent (spec §5.2, §9.2); `message` is a human's and `fact` a report's errored,
 * crashed or lost-work fact (spec §9.1), each one attempt (notices never wake).
 */
const ERRORED_WAKES: ReadonlySet<WakeReason> = new Set([
  "crash_recovery",
  "restart",
  "reset",
  "message",
  "fact",
]);

/** The entry for a joined row (spec §7.3, §8.4); one shape for `init()`, `receive` and the deliveries. */
function entryOf(r: PendingRow): MessageEntry {
  const {
    fromHandle,
    fromRef,
    fromKind: senderKind,
    recipientMentions,
    subjectHandle,
    subjectRef,
    subjectDisplayName,
    redirectedFromMention,
    ...row
  } = r;
  let from: string;
  let fromKind: MessageEntry["fromKind"] = "system";
  if (row.kind === "system") from = "@brownie";
  // S9: a scheduled row has no sender columns; it is from the scheduler (its author travels as `by`).
  else if (row.kind === "scheduled") from = "@scheduler";
  else if (fromHandle && senderKind) {
    from = `@${fromHandle}`;
    fromKind = senderKind;
  } else if (row.kind === "message") throw new Error(`message ${row.id} has no sender`);
  else from = "@brownie";
  const entry: MessageEntry = {
    kind: "message",
    row,
    from,
    fromKind,
    ...(fromRef && senderKind ? { fromMention: mentionOf(fromRef) } : {}),
    ...(recipientMentions ? { recipientMentions } : {}),
    ...(subjectRef ? { about: mentionOf(subjectRef) } : {}),
    ...(redirectedFromMention ? { redirectedFrom: redirectedFromMention } : {}),
  };
  if ((row.kind === "peer_joined" || row.kind === "peer_left") && subjectHandle) {
    const left = row.kind === "peer_left" ? peerLeftOf(row.body) : undefined;
    entry.subject = {
      handle: subjectHandle,
      displayName: subjectDisplayName ?? subjectHandle,
      relation: row.notice === "report" ? "report" : "peer",
      ...(left ? { left } : {}),
    };
  }
  return entry;
}

const taskFieldsOf = (
  row: MessageRow & { taskNumber?: number | null; taskTitle?: string | null },
) => ({
  ...(row.taskNumber ? { taskKey: taskKey(row.taskNumber) } : {}),
  ...(row.taskTitle ? { taskTitle: row.taskTitle } : {}),
  ...(row.commentId ? { commentId: row.commentId } : {}),
});

/** S9: a `scheduled` row's envelope attributes; `due` carries the schedule zone's offset at that instant. */
const scheduleFieldsOf = (
  row: MessageRow & {
    scheduleKey?: string | null;
    scheduleZone?: string | null;
    authorMention?: string | null;
    authorKind?: "human" | "agent" | null;
  },
) =>
  row.kind === "scheduled" && row.scheduleKey
    ? {
        scheduleKey: row.scheduleKey,
        ...(row.authorMention ? { by: row.authorMention } : {}),
        ...(row.authorKind ? { byKind: row.authorKind } : {}),
        ...(row.dueAt ? { due: formatOffsetIso(row.dueAt, row.scheduleZone ?? "UTC") } : {}),
        ...(row.firings ? { firings: row.firings } : {}),
        ...(row.late ? { late: true } : {}),
      }
    : {};

const queueScheduleOf = (row: MessageRow & { scheduleKey?: string | null }) =>
  row.kind === "scheduled" && row.scheduleKey
    ? {
        scheduleKey: row.scheduleKey,
        ...(row.firings ? { firings: row.firings } : {}),
        ...(row.late ? { late: true } : {}),
        ...(row.dueAt ? { dueAt: row.dueAt.toISOString() } : {}),
      }
    : {};

const toBatchRow = (e: MessageEntry): BatchRow => ({
  id: e.row.id,
  kind: kindOf(e.row),
  // A principal is its mention here (rendered when the batch is written); Brownie and the scheduler stay words.
  from: e.fromMention ?? e.from,
  fromKind: e.fromKind,
  ...(e.recipientMentions ? { to: e.recipientMentions } : {}),
  urgent: e.row.urgent,
  body: e.row.body,
  createdAt: e.row.createdAt,
  ...(e.about ? { about: e.about } : {}),
  // B3 §8.3: delivered to the parent of the archived session it was meant for.
  ...(e.redirectedFrom ? { redirectedFrom: e.redirectedFrom } : {}),
  // A report's fact (spec §9.1) carries its fact code: the envelope's `fact`, with `about` naming the report.
  ...(isFactRow(e.row) && e.row.notice ? { fact: e.row.notice } : {}),
  ...(e.subject ? { subject: e.subject } : {}),
  // A report's fact from an event in its session: the UI's deep link; never part of the text the model reads.
  ...(isFactRow(e.row) && e.row.subjectSeq !== null ? { subjectSeq: e.row.subjectSeq } : {}),
  // S8: a task message names its task; a `task_update`'s notice is its fact code (the UI keys on it, never on prose).
  ...taskFieldsOf(e.row),
  ...scheduleFieldsOf(e.row),
  ...(e.row.kind === "task_update" && e.row.notice ? { fact: e.row.notice } : {}),
  // The end-of-loop reminder is a system notice the UI shows as a Brownie line, not speech; never part of the text the model reads.
  ...(e.row.kind === "system" && e.row.notice === "reminder" ? { notice: "reminder" } : {}),
  // U3 §13.2: a UI field on the envelope; never part of the text the model reads.
  ...(e.row.clientMessageId ? { clientMessageId: e.row.clientMessageId } : {}),
  // U3 §13.5: a UI field too; the body already carries the `[attached: …]` lines the model reads.
  ...(e.row.attachments?.length ? { attachments: e.row.attachments } : {}),
});

/** How long an escalated stop (SIGKILL, container stop) may take to produce the exit (spec §9.6). */
const ESCALATION_EXIT_MS = 5_000;
/** Spec §9.6's text; the pid, when known, is in the detail (the status line is just "Errored"). */
export const stopFailedMessage = (pid: number | undefined) =>
  `The agent's process can't be stopped. Check the host${pid ? ` (pid ${pid})` : ""} or Docker, then restart again.`;
/** A local start found the previous process's journal and couldn't reap it (spec §9.6, §12). */
const previousProcessMessage = (pid: number | undefined) =>
  `The agent's previous process couldn't be stopped. Check the host${pid ? ` (pid ${pid})` : ""}, then restart again.`;

/** How long an archive waits in all for workloads to stop on their runners (`ArchiveStopLimit`). */
export const ARCHIVED_STOP_MS = 10_000;
/** What is left of an archive's wait for workload stops. An agent's sessions, archived before it, share one. */
export type ArchiveStopLimit = { leftMs: number };
export const archiveStopLimit = (): ArchiveStopLimit => ({ leftMs: ARCHIVED_STOP_MS });
/** A start refused because the agent was terminated (S7 §8 step 1): not recorded as a start failure. */
const TERMINATED_START = "The agent was terminated.";

/** The owed-notification bound (spec §6.1). */
const OWED_BOUND_MS = 30_000;
/** Local process-tree snapshots while a turn is open or a task is live (spec §12). */
const JOURNAL_SNAPSHOT_MS = 10_000;
/** The pause when a `rejected` rate limit reports no usable reset time (spec §7.2). */
const RATE_LIMIT_FALLBACK_MS = 30 * 60_000;
/** A background subagent's progress re-publishes the status at most this often (spec §3.2). */
const PROGRESS_INTERVAL_MS = 500;
/** Claude expires an in-session cron 7 days after it was created (spec §6.2). */
const CRON_EXPIRY_MS = 7 * 24 * 3_600_000;
const DEFAULT_WARM_WINDOW_MINUTES = 70;

/**
 * The zone Claude's process runs in, which `humanSchedule` is written in (S9 §10.2), from the runner's
 * `capabilities.clock`: UTC in a container (the base image sets no `TZ`, and S9 passes none; follow-up #66), the
 * server's resolved zone on a host, and when the runner isn't known.
 */
export const cronZoneOf = (clock: IsolationCapabilities["clock"] | undefined) =>
  clock === "utc" ? "UTC" : teamZoneDefault();

type LiveCron = {
  recurring: boolean;
  humanSchedule: string;
  nextFireAt: number;
  createdAt: number;
  /** From `CronCreate`'s result: whether the harness persisted it (S0/S9 V2: not in headless mode). */
  durable: boolean;
};

/**
 * Every batch goes through groupEnvelopes, the one owner of envelope-body escaping. Principals are mentions until now: one
 * query names every ref of the batch, and each attribute and body is rendered with its current handle (spec §4.4).
 */
async function toEnvelopes(
  batch: MessageEntry[],
  mentionLookup: (
    texts: readonly string[],
  ) => Promise<(ref: string) => MentionPrincipal | undefined>,
  /** A Chief of Staff's first batch: its greeting to the owner, as a leading `system` envelope from Brownie. */
  welcome?: { id: string; ownerName: string; body: string },
): Promise<BrownieMessage[]> {
  const rows = batch.map(toBatchRow);
  if (welcome)
    rows.push({
      id: welcome.id,
      kind: "system",
      from: "@brownie",
      fromKind: "system",
      urgent: false,
      body: `You already greeted ${welcome.ownerName} with this message:\n\n${welcome.body}`,
      createdAt: new Date(0), // before everything: notices sort by time
    });
  const texts = rows.flatMap((r) => [
    r.from,
    r.body,
    ...(r.to ?? []),
    ...(r.about ? [r.about] : []),
    ...(r.by ? [r.by] : []),
    ...(r.redirectedFrom ? [r.redirectedFrom] : []),
  ]);
  const lookup = await mentionLookup(texts);
  const show = (t: string) => renderMentions(t, lookup, "agent");
  const out = groupEnvelopes(
    rows.map((r) => ({
      ...r,
      from: show(r.from),
      body: show(r.body),
      ...(r.to ? { to: r.to.map(show) } : {}),
      ...(r.about ? { about: show(r.about) } : {}),
      ...(r.by ? { by: show(r.by) } : {}),
      ...(r.redirectedFrom ? { redirectedFrom: show(r.redirectedFrom) } : {}),
    })),
  );
  // Viewport spec §5.4: the hand-back notices lead their batch ("anything that arrived meanwhile follows"), ahead of
  // notices older than them, which groupEnvelopes orders by time; among themselves, in queue order (as they happened).
  // B3 §8.2: so does a restored session's `session_restored`, ahead of rows left pending at its archive.
  const lead = batch
    .filter((e) => e.row.notice === "viewport_handback" || e.row.notice === "session_restored")
    .map((e) => e.row.id);
  if (!lead.length) return out;
  const leads = lead.flatMap((id) => out.filter((m) => m.id === id));
  return [...leads, ...out.filter((m) => !lead.includes(m.id))];
}

/** I7 §9.2: what a `restartNow` did; it never waits for the start. */
export type RestartOutcome = {
  status: "restarting" | "restart_pending" | "not_running" | "restarted_idle";
  note?: string;
};

/** I7 §9.2 row 8: the refusal text, from what a forced restart would stop. */
const lostWorkMessage = (handle: string, lost: { tasks: string[]; crons: string[] }) => {
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const parts = [
    ...(lost.tasks.length
      ? [
          `${plural(lost.tasks.length, "background task")} (${lost.tasks.map((t) => `\`${t}\``).join(", ")})`,
        ]
      : []),
    ...(lost.crons.length ? [plural(lost.crons.length, "cron")] : []),
  ];
  return `@${handle} has ${parts.join(" and ")}; pass force: true to restart anyway.`;
};

export class AgentRuntime {
  agent: AgentRecord;
  private readonly jobs = new SerialQueue();
  private proc: HarnessProcess | undefined;
  /** The harness of the last launched process: whose adapter reads its events. */
  private procHarness: HarnessId | undefined;
  private deadProc: HarnessProcess | undefined;
  private sessionStarted = false; // session_started seen for this process
  private starting = false; // a start is between its API job and the spawn (prepare may be waiting on the ref lock)
  private openTurnId: string | undefined;
  /** U3 §5.2: when the open turn's `turn_started` was stored (ISO); set and cleared with `openTurnId`. */
  private turnStartedAt: string | undefined;
  /** The credential the live process was launched with (`reload()` may move the agent since); cleared on exit. */
  private procCredentialId: string | undefined;
  /** That credential's generation when the process read its value: a replace since makes the process's rate-limit events stale. */
  private procCredentialGeneration: number | undefined;
  /** A ChatGPT sign-in's account file's etag when the live process started: a later refresh failure is weighed by it. */
  private procAccountEtag: string | undefined;
  /** A ChatGPT credential's auth failure already restarted this agent; reset by any successful turn (spec §8.3). */
  private authRestarted = false;
  private lastUsage: Extract<HarnessEvent, { type: "usage" }> | undefined;
  private queue: Entry[] = [];
  private readonly seen = new Set<string>(); // every row id this runtime loaded or was handed (S6 §7.3)
  private inFlight: MessageEntry[][] = []; // written, waiting for session_started
  private awaiting: WrittenBatch[] = []; // written with no open turn, settled at the next turn_end
  private absorbed: WrittenBatch[] = []; // written into the open turn (already stamped with it)
  /** An exit's snapshot of `awaiting` and `absorbed` until its close settles, so `workingFor` never goes blank (I1 §6.3). */
  private closing: WrittenBatch[] | undefined;
  private compactInFlight = false;
  /** A manual `compact_failed` arrived while `compactInFlight`: whether Claude then sends the compact's own
   *  `turn_end{command: "compact"}` is unverified, so the next origin-less `turn_end` also ends the compact. */
  private compactFailedSeen = false;
  /**
   * I1 §6.3 (D3): the user's message a turn is working on, read synchronously for `GET /chat`. `key` is the id of the
   * user's first message in the batch (or, with none awaiting, the first absorbed into the open turn); `since` is that
   * batch's write time. Reports an exit's snapshot until its close settles.
   */
  workingFor(userId: string): { key: string; since: string } | null {
    for (const b of [...(this.closing ?? []), ...this.awaiting, ...this.absorbed]) {
      const key = b.firstIdBySender.get(userId);
      if (key) return { key, since: b.writtenAt };
    }
    return null;
  }

  /** I1 §5.1: a raw entry was written and its turn hasn't ended; nothing is written behind it (like a compact). */
  private rawInFlight = false;
  /** I1 §7: the written raw entry is the agent's own command. */
  private rawSelf = false;
  /** I1 §7: the agent's own `/compact` was written; `failed` once a `compact_failed` came after it. Gone on exit. */
  private selfCompact: { failed: boolean } | undefined;
  /** U3 §13.3: written commands' ids and senders (the newest few), for the Cancel that arrives too late. */
  private readonly writtenRaw = new Map<string, string>();
  /** U3 §13.3: `userId \0 clientMessageId` → the dispatch's entry, queued or written (the newest few). */
  private readonly rawRetries = new Map<string, RawEntry | CompactEntry>();
  private hold: ReturnType<typeof setTimeout> | undefined;
  /** Spec §5.1: a human holds the agent's browser (in memory only). Every write and wake is held while it is set. */
  private takeover: TakeoverState | undefined;
  /**
   * Viewport spec §5.1, §6 (D38): the agent's open handoff request, from its `handoff_requests` row: read at `init()`
   * and kept by the handoff service (`handoffChanged`) after each commit, so a restart keeps the pin. It counts as busy.
   */
  private openHandoff: OpenHandoff | undefined;
  private readonly takeoverListeners = new Set<
    (s: TakeoverState | undefined, ended?: TakeoverEnded) => void
  >();
  private errored: boolean;
  private archived: boolean;
  /** Who archived the agent (`markArchived`), for the hand-back that ends a takeover (viewport spec §5.6). */
  private archivedBy: string | undefined;
  /** What this archive may still wait for its workload to stop. */
  private archiveStop = archiveStopLimit();
  /** This archive's own stop of the workload, also past the archive's limit: whether it worked. */
  private archivedStop: Promise<boolean> | undefined;
  // S7 §8 step 1: the termination latch, separate from `archived` (which reload reassigns from the row). Only ever OR'd
  // in from `terminated_at` and cleared only by `unmarkTerminated()`. `terminationCommitted`: the row says so (the
  // status shows it, arriving rows are rejected); a provisional latch only holds everything still.
  private terminated: boolean;
  private terminationCommitted: boolean;
  // Provisional latches not yet committed or undone: concurrent terminations (a tool call and a human) each set one,
  // and a failed one must not undo another still in flight.
  private provisionalLatches = 0;
  // What the first provisional latch held back, restored when the last one is undone.
  private restartPendingAtLatch = false;
  private pendingWakeAtLatch = false;
  private lastError: string | undefined;
  private errorKind: ErrorKind | undefined;
  /** A move waiting for the workspace's other sessions (runners spec §6.6): the labels of the runners it moves between. */
  private pendingMove: { to: string; from: string | null } | undefined;
  // Spec §9.2: an attempt to bring back interrupted work is in progress (persisted). `attemptReason` is its wake's
  // reason (the only wake accepted meanwhile); the attempt succeeds at the first origin-less turn_end after a batch.
  private attempting: boolean;
  private attemptReason: WakeReason | undefined;
  private attemptBatchWritten = false;
  // A human's message (or a report's update) reached an errored agent whose failing process hadn't exited yet: attempt
  // at that exit, for this reason.
  private attemptOwedAtExit: WakeReason | undefined;
  // S6 §9.1 (R4): `errored` is forwarded at most once per errored episode, which runs until the error clears (an
  // attempt succeeds or Start a new session). Loaded from `errored_reported`, which the Router sets durably.
  private erroredForwarded: boolean;
  private readonly escalations = new WeakMap<HarnessProcess, Promise<void>>();
  private readonly tokenGens = new WeakMap<HarnessProcess, number>(); // the token generation each process was started with
  private readonly escalationRecorded = new WeakSet<HarnessProcess>();
  private readonly escalated = new WeakSet<HarnessProcess>(); // SIGKILLed or container-stopped: its exit reaps (§9.6)
  private escalationTimer: ReturnType<typeof setTimeout> | undefined;
  private lastStatusJson = "";
  /** The open end-of-loop window: from the agent going working to its going idle (spec: end-of-loop reminder). */
  private loop:
    | {
        startedAt: Date;
        didWork: boolean;
        byHint: boolean;
        endedBadly: boolean;
        /** Turns ended in this loop; the first one's origin decides `byOwnCron`. */
        turns: number;
        /** Started by the agent's own in-session cron (CronCreate, /loop): no told-no-one reminder (the CPO's rule). */
        byOwnCron: boolean;
      }
    | undefined;
  /** The next loop starts because of a reminder: it never gets a second one. */
  private nextLoopByHint = false;
  /**
   * The humans a queued reminder's loop owed an answer: their Chat changes when the reminder is queued, and again when
   * its loop ends or the reminder is dropped (its batch has no human sender, so no other frame reaches them).
   */
  private reminderOwed: string[] = [];
  /**
   * The senders whose Chat a turn end closes: told after the loop's end decision (the reminder is queued by then), so
   * a fetch in between cannot cache a no_reply outcome the reminder is about to change. Sent once, by the handler.
   */
  private closingAfterLoop: string[] | undefined;
  /** A loop's end (its reminder decision and delivery) is under way: the agent is not idle until it is done. */
  private loopEnding = false;
  private submitted = 0;
  // Apply-restart (spec §13)
  private restartPending = false;
  /**
   * I7 §9.5: the pending restart is a self-edit's: its exit adds a waking `config_continue` notice and wakes the agent.
   * Set only with `restartPending` (by `requestRestart`), kept by Stop crons' takeover, and consumed or cleared by
   * every exit and every stop or takeover that clears `restartPending`, so a crash or archive never carries it.
   */
  private pendingWake = false;
  /** I2 §7.3: the change lines the pending restart applies (`restartChanges`); cleared on every exit and launch. */
  private pendingChanges = new Set<string>();
  /** I2 §7.2: the config lines of the pending restart, `describeChanges(started, current)`; replaced, never unioned. */
  private configChanges: string[] = [];
  /** A pending restart was also asked for by something other than a config change (credential, grants, manager). */
  private otherRestartCause = false;
  /**
   * Browser spec §4.6, §9: the Browser setting as this runtime last saw it (read at load, a start's config, or a config
   * change read while nothing runs); undefined before any (read as on). Turning it off removes the container: at the config
   * restart that applies it, or at once when no process runs (`ConfigChanges` asks for that even then).
   */
  private browserLastOn: boolean | undefined;
  /** The Docker inside setting as this runtime last saw it (read at load, a start's config, or a config change). */
  private dockerOn: boolean | undefined;
  /** A Sysbox refresh for this runtime's summary is under way: one at a time per runtime. */
  private sysboxRefreshing = false;
  /**
   * T-11 §6.7: the Docker inside state of the last start that launched (undefined before any; null when it launched
   * with none). The fallback notice is sent only when a start's state differs from it, and the summary reads it.
   */
  private dockerInsideState: DockerInsideState | null | undefined;
  /**
   * I2 §6.2: the config the current process started with (`PreparedSpec.effective`), set at the launch and cleared at
   * its exit; undefined while nothing runs. Whatever describes the running process reads it. Holds env values: never log
   * it.
   */
  started: Effective | undefined;
  /**
   * I2 §7.3: the store-clock stamp taken before the current process's prepare. A `config_changed` row created after it
   * describes a change this process may not have, so it is held for the next process.
   */
  private procStartedAt: Date | undefined;
  /**
   * I2 §6.2: the image the next Docker start is expected to use, which the Supervisor's synchronous `refOf` checks and
   * pulls before the grant. Kept by `AgentRuntimes` for a loaded runtime (undefined when the config was invalid at
   * load) and refreshed on every config change; a start that resolves another image updates it and goes back through
   * the pull.
   */
  nextImage: string | undefined;
  /** The runner `nextImage` is checked and pulled on (the config's `runner`), kept with it. */
  nextImageRunner: string | undefined;
  /**
   * I7 §9.2.1: a cut restart is under way. While set, nothing is written to the old process (`flush`), whoever calls it.
   * Cleared by every exit and by `stop()`; the fallback is its bound (`holdTimeoutMs`), cleared with it.
   */
  private restartNowPending?: { by: string; changes: string[] | null };
  private restartNowFallback?: ReturnType<typeof setTimeout>;
  private stopping = false; // a deliberate stop of the current process began: flush() writes nothing
  /** S7 §8 step 5: the sweep's last Docker list showed a container left for this terminated agent. */
  private containerListed = false;
  private stopsInProgress = 0; // stop() calls not yet returned: no process may be spawned meanwhile
  private afterExit: AfterExit | undefined; // the intent of the stop in progress, consumed by the `exited` job
  private noStart = false; // the closing latch (spec §5.6): never launch again
  /**
   * Spec §7.5: a session's fork, set by `forkOnStart` before its first wake. Each start of a session with no harness session
   * id of its own forks from it; the `session_started` that stores the harness session id spends it.
   */
  private pendingFork: ForkFrom | undefined;
  /** Spec §7.5 step 5: the anchor a fork started from, checked once at the session's first turn end on its own session. */
  private forkCheck: { anchor: string; sourceId?: string } | undefined;
  /**
   * The session's last fork carried the parent's turn (`FORK_CARRIED`), and no new fork was set since: a later
   * `FORK_LOST` keeps that reason, so the next Restart cuts again instead of reusing the snapshot that carried it.
   */
  private forkWasCarried: boolean;
  /** A Chief of Staff whose owner is disabled: it acts for them, so nothing starts (its queue is kept). */
  private ownerDisabled = false;
  // The runner of the last launched process (or of a workload a start left that couldn't be stopped): its exit and
  // cleanup follow it, even if the row changed since.
  private procRunner: Runner | undefined;
  /** The runner the journal names, as last read or written (the cleanup's runner when no process ran here). */
  private recordedRunnerId: string | undefined;
  private runningImage: string | undefined; // Docker: the image the live process was started from
  // A start whose container couldn't be stopped (spec §9.6): stop_failed, and startNow must not give the slot back.
  private keepSlotAfterFailedStart = false;
  private readonly slots: SlotPort;
  private failingProc: HarnessProcess | undefined; // a start that failed (spawn/resume error) and is being stopped
  /** The background tasks of the current process, each joined to the tool call that started it (T-6 §5). */
  private readonly bg = new BackgroundTasks();
  /** U3 §11.2: partial messages of the current process, in memory only; published as coalesced `live` frames. */
  private readonly liveState = new LiveState(
    (body) => this.publishLive(body),
    undefined,
    (callId) => this.onSubagentProgress(callId),
  );
  /** A trailing status publish for a background subagent's progress (at most one per PROGRESS_INTERVAL_MS). */
  private progressTimer: ReturnType<typeof setTimeout> | undefined;
  private crons = new Map<string, LiveCron>(); // the live in-session crons (spec §6.2): pin the agent
  /** S9 §10.3: a Stop crons waiting for the first moment the agent isn't busy; `by` is the human's `@handle`. */
  private stopCronsPending: { by: string } | undefined;
  private stopCheckQueued = false;
  /**
   * Notification turns owed: one per finished background task, paid by each task-notification turn end, zeroed by the
   * 30 s bound. Viewport spec §5.3 also reads it as a self-started turn's `cause` (`task` while one is owed).
   */
  private owedNotifications = 0;
  /**
   * Viewport spec §5.2: Take over ended the barrier of a written command whose turn hadn't opened. Its late turn is the
   * Brownie's, not self-started: interrupted but not recorded. Consumed by the next turn (or an origin-less turn end).
   */
  private rawAbandoned = false;
  private owedTimer: ReturnType<typeof setTimeout> | undefined;
  private warmTimer: ReturnType<typeof setTimeout> | undefined;
  /** Viewport spec §5.2: the bound on a Stop and take over's `stop_task`s (`STOP_TASK_WAIT_MS`). */
  private stopTaskTimer: ReturnType<typeof setTimeout> | undefined;
  private warmArmedAt: number | undefined; // when the armed warm timer's window began (S10 §8.2)
  private cronExpiryTimer: ReturnType<typeof setTimeout> | undefined;
  private cronExpiryAt: number | undefined;
  // runtime_journal (spec §12): the tasks/crons part and the local process part, merged into one write.
  private journalWork: LostWork = { tasks: [], crons: [] };
  private journalProc: ProcessPart | undefined;
  // Pids a pre-start reap signalled (spec §12): kept in the journal until a later reap, in case one survived.
  private carriedPids: ProcessPart["descendants"] = [];
  private journalJson = "null"; // what was last written, without takenAt
  // Task 15b: a live ambient task, journaled so a boot after a server crash can say it stopped.
  private journalAmbient = false;
  /**
   * Task 15b: the stop under way cut (or is cutting) a turn short. Set before the stop and journaled (`turnWasOpen`);
   * the exit (or, after a server crash, the boot) turns it into the one `turn_cut_off` notice and clears it.
   */
  private turnCut = false;
  private snapshotTimer: ReturnType<typeof setTimeout> | undefined;
  private rateLimitedTurn = false; // a `rate_limited` event since the last turn end (spec §7.3)
  /** The last turn end, delivery or start (spec §5.3). */
  lastActivityAt = Date.now();
  // S7 §10.3: the latest activity this runtime recorded (start, turn end, delivery); undefined until one happens. The
  // TTL check takes the later of it and the row's, so a lost `setLastActivity` write never gets an active agent reaped.
  private activityRecorded: number | undefined;

  constructor(private readonly d: RuntimeDeps) {
    this.agent = d.agent;
    this.browserLastOn = d.browserOn;
    this.dockerOn = d.dockerOn;
    this.errored = d.agent.status === "errored";
    this.erroredForwarded = d.agent.erroredReported;
    this.lastError = d.agent.lastError ?? undefined;
    this.forkWasCarried = d.agent.lastError === FORK_CARRIED;
    const kind = errorKindSchema.safeParse(d.agent.errorKind);
    this.errorKind = kind.success ? kind.data : undefined;
    this.attempting = d.agent.attempting;
    this.archived = Boolean(d.agent.archivedAt);
    this.terminated = Boolean(d.agent.terminatedAt);
    this.terminationCommitted = this.terminated;
    this.slots = d.slots;
  }

  async init() {
    this.agentRefValue = await this.ref();
    // The row may have been terminated since it was read for the constructor.
    const r = await this.d.store.agentByIdSystem(this.agent.id);
    this.recordedRunnerId = r?.runtimeJournal?.runnerId ?? this.agent.runtimeJournal?.runnerId;
    if (r?.terminatedAt && !this.terminationCommitted) this.markTerminated({ committed: true });
    if (this.terminationCommitted) {
      // S7 §8: a terminated agent receives nothing. A row still pending to it (one that raced in during a crash window)
      // is rejected, never queued.
      this.chatChanged(await this.d.store.rejectPending(this.agent.id));
      return;
    }
    this.openHandoff = await this.d.handoffs?.open(this.agent.id);
    this.ownerDisabled = await this.d.store.chiefOwnerDisabled(this.agent.id);
    // Everything pending is queued: a fact or peer event waits for the next batch, and an errored agent's ride along
    // with its recovery (loading it never starts an attempt).
    const pending = (await this.d.store.pendingQueue(this.agent.id)).map(entryOf);
    for (const e of pending) this.seen.add(e.row.id);
    this.queue = pending;
  }

  /**
   * S6 §8, spec §9.1: a report's fact or a peer event handed over after its commit, unless this runtime already has it.
   * It is queued; a fact that wakes is delivered by `deliver` instead, and a passive one rides along with the next
   * batch. Terminated (committed): the row is rejected. Archived: it just stays pending (spec §16's `rejected` rule is
   * about send_message, Router-side). A provisional latch keeps it unwritten (S7 §8 step 1).
   */
  receive(row: PendingRow): Promise<void> {
    return this.run(async () => {
      if (this.terminationCommitted) {
        if (!this.seen.has(row.id)) await this.d.store.markRejected(row.id);
        return;
      }
      if (this.seen.has(row.id) || this.archived) return;
      this.seen.add(row.id);
      this.insertByCreated(entryOf(row));
      this.publishQueue();
    });
  }

  /**
   * The wake of a delivery from inside a job. `attempts`: an errored agent makes one attempt (spec §9.2), or one at
   * its failing process's exit. `inline` for an API job (an immediate start failure rejects the call).
   */
  private async wakeToDeliver(reason: WakeReason, o: { attempts: boolean; inline: boolean }) {
    if (o.attempts && this.messageStartsAttempt()) return this.beginAttempt(reason, o.inline);
    if (o.attempts && this.messageMayAttempt() && this.proc) this.attemptOwedAtExit = reason;
    if (o.inline) await this.wakeInline(reason);
    else if (!this.proc) await this.wakeFromJob(reason);
  }

  // ---------- public API (each runs as a job) ----------

  /**
   * S6 §7.3: a committed `message` row handed over by the Router. Inserted in (created_at, id) order after the
   * notices unless this runtime already has it (`init()` may have loaded it); the wake, the urgent interrupt and the
   * flush run while it is still queued, and are skipped once it has already been written. Archived meanwhile: the row
   * becomes `rejected`. A human's message, or a report's waking fact (`reason` `fact`, spec §9.1), starts one attempt
   * on an errored agent; another agent's wakes with `reason` (default `agent_message`; S7's brief: `spawned`), which
   * wakes no errored one and is never an attempt.
   */
  deliver(
    row: PendingRow,
    o: { sender: "human" | "agent"; fromLabel: string; reason?: WakeReason },
  ): Promise<QueueItem> {
    return this.apiJob(async () => {
      if (this.terminationCommitted) {
        // S7 §8 step 2: the transaction rejected what was pending; a row handed over after it is rejected here.
        this.chatChanged([await this.d.store.markRejected(row.id)]);
        throw new AgentTerminatedError(this.agent.handle);
      }
      if (this.archived) {
        this.chatChanged([await this.d.store.markRejected(row.id)]);
        const at = this.queue.findIndex((e) => e.kind === "message" && e.row.id === row.id);
        if (at !== -1) {
          this.queue.splice(at, 1);
          this.publishQueue();
        }
        throw new AgentArchivedError(this.agent.handle);
      }
      let entry = this.queue.find(
        (e): e is MessageEntry => e.kind === "message" && e.row.id === row.id,
      );
      if (!this.seen.has(row.id)) {
        entry = entryOf(row);
        this.seen.add(row.id);
        this.insertByCreated(entry);
        this.publishQueue();
      } else if (!entry) {
        // Already written (boot reconciliation's wake loaded and delivered it while the Router waited on `booted`):
        // nothing to wake for, and an urgent interrupt now would stop the very turn reading it.
        return this.itemOf(entryOf(row));
      } else if (row.kind === "scheduled") {
        // S9 §8.2 rule 3: a firing replaced this still-queued row. Re-read it and take the stored version only if it
        // covers more firings, so an older hand-off arriving after `init()` loaded a newer one never regresses it.
        const fresh = await this.d.store.pendingJoined(row.id);
        if (!fresh) return this.itemOf(entry); // written meanwhile, or rejected: as for any seen id
        if ((fresh.firings ?? 0) > (entry.row.firings ?? 0)) {
          entry.row = fresh;
          this.publishQueue();
        }
      }
      // A provisional latch (S7 §8 step 1): queued and seen, but no wake, interrupt or flush. If the termination
      // fails, `unmarkTerminated` delivers it; if it commits, the transaction rejected it.
      if (this.terminated) return this.itemOf(entry ?? entryOf(row));
      // A human's message to an errored agent is one attempt (spec §9.2); notices never wake one.
      if (o.sender === "human")
        await this.wakeToDeliver("message", { attempts: true, inline: true });
      // A waking fact of a report (spec §9.1) is one attempt too, so it sets up the attempt's bookkeeping like a message.
      else if (o.reason === "fact")
        await this.wakeToDeliver("fact", { attempts: true, inline: true });
      else await this.wakeInline(o.reason ?? "agent_message");
      if (row.urgent) await this.urgentInterrupt(o.fromLabel);
      await this.flush();
      return this.itemOf(entry ?? entryOf(row));
    });
  }

  /**
   * U3 §13.2: the queue item a repeated send answers with: the queued entry while it is still queued (so a Stop's
   * `waitReason` shows), otherwise the row's own.
   */
  itemFor(row: PendingRow): QueueItem {
    const queued = this.queue.find((e) => e.kind === "message" && e.row.id === row.id);
    return this.itemOf(queued ?? entryOf(row));
  }

  /**
   * At its (created_at, id) place, so concurrent sends keep their order: it moves ahead only of newer messages at the
   * tail, never of a notice or a compact (a barrier).
   */
  private insertByCreated(entry: MessageEntry) {
    let at = this.queue.length;
    for (; at > 0; at--) {
      const e = this.queue[at - 1];
      if (e?.kind !== "message" || isNotice(e) || byCreated(e, entry) < 0) break;
    }
    this.queue.splice(at, 0, entry);
  }

  /**
   * U3 §6.4 (Q26, D2): the sender withdraws a message nothing has written yet. Only their own `kind = 'message'` row
   * (`NotSenderError` otherwise), only while it is still in the queue (in flight, awaiting or written:
   * `AlreadyDeliveredError`), and the row changes only if it is still pending and unwritten. A wake already under way
   * is left alone. Resolves to the cancelled item; one already cancelled resolves to it again (idempotent).
   */
  cancelQueued(messageId: string, userId: string): Promise<QueueItem> {
    return this.apiJob(async () => {
      const cmd = this.cancelRaw(messageId, userId);
      if (cmd) return cmd;
      const row = await this.d.store.messageRow(messageId);
      assertSender(row, { agentId: this.agent.id, userId });
      // Already cancelled (a second tab, a retried DELETE): idempotent, the same item; it was never delivered.
      if (row.state === "cancelled")
        return this.itemOf(entryOf(await this.d.store.pendingRow(messageId)));
      const at = this.queue.findIndex((e) => e.kind === "message" && e.row.id === messageId);
      const entry = this.queue[at];
      if (!entry) throw new AlreadyDeliveredError();
      if (!(await this.d.store.cancelPending(messageId))) throw new AlreadyDeliveredError();
      this.queue.splice(at, 1);
      this.publishQueue();
      this.chatChanged([userId]);
      return this.itemOf(entry);
    });
  }

  /**
   * U3 §13.3 (Q39): a held command is the sender's to cancel, with no restore; another user gets `NotSenderError`, and
   * a written one `AlreadyDeliveredError` (for its sender). Undefined when `id` is no command's.
   */
  private cancelRaw(id: string, userId: string): QueueItem | undefined {
    const at = this.queue.findIndex((e) => e.kind === "raw" && e.id === id);
    const entry = this.queue[at];
    if (entry?.kind === "raw") {
      if (entry.userId === undefined || entry.userId !== userId) throw new NotSenderError();
      this.queue.splice(at, 1);
      this.publishQueue();
      return this.itemOf(entry);
    }
    const sender = this.writtenRaw.get(id);
    if (sender === undefined) return undefined;
    if (sender !== userId) throw new NotSenderError();
    throw new AlreadyDeliveredError();
  }

  /**
   * U3 §6.4: Undo of a cancel. The same sender check; `AgentEndedError` on a terminated or archived agent. The row is
   * pending again and goes back among the still-queued items by `createdAt` (next, if later ones were written
   * meanwhile), then wakes and flushes like a delivery, without the `seen` guard (its id is known) and never with an
   * urgent interrupt. A message that isn't cancelled is left as it is: still queued, a no-op; otherwise
   * `AlreadyDeliveredError`.
   */
  restoreQueued(messageId: string, userId: string): Promise<void> {
    return this.apiJob(async () => {
      assertSender(await this.d.store.messageRow(messageId), {
        agentId: this.agent.id,
        userId,
      });
      if (this.terminated || this.archived) throw new AgentEndedError(this.agent.handle);
      if (!(await this.d.store.restoreCancelled(messageId))) {
        if (this.queue.some((e) => e.kind === "message" && e.row.id === messageId)) return;
        throw new AlreadyDeliveredError();
      }
      const row = await this.d.store.pendingJoined(messageId);
      if (!row) throw new Error(`message ${messageId} is not pending after its restore`);
      this.seen.add(row.id);
      this.insertByCreated(entryOf(row));
      this.publishQueue();
      this.chatChanged([userId]);
      await this.wakeToDeliver("message", { attempts: true, inline: true });
      await this.flush();
    });
  }

  /**
   * Adds (or refreshes) a `@brownie` notice. Call inside a job. A new notice goes ahead of every non-notice entry
   * (older pending messages, rolled-back batches); a replaced pending one only changes its body. `first`: it goes (or
   * moves) to the head of the queue, ahead of other notices too (the hand-back, viewport spec §5.4). Starts nothing.
   */
  async addNotice(
    type: NoticeType,
    body: string,
    subjectAgentId?: string,
    o: { first?: boolean } = {},
  ) {
    const row = await this.d.store.createNotice(
      {
        toAgentId: this.agent.id,
        notice: type,
        body,
        ...(subjectAgentId ? { subjectAgentId } : {}),
      },
      { inFlightIds: this.inFlight.flat().map((e) => e.row.id) },
    );
    if ("dropped" in row) this.dropQueued(row.id);
    else this.placeNotice(row, o.first);
    this.publishQueue();
  }

  /**
   * An ended session's rows that moved to its parent or were cancelled leave this runtime's queue, so a restore never
   * writes them to the session too.
   */
  dropQueuedRows(ids: readonly string[]): void {
    if (!ids.length) return;
    const gone = new Set(ids);
    const before = this.queue.length;
    this.queue = this.queue.filter((e) => !(e.kind === "message" && gone.has(e.row.id)));
    if (this.queue.length !== before) this.publishQueue();
  }

  /** A queued notice whose row is gone (a config notice whose flips cancelled out, #360) leaves the queue. */
  private dropQueued(id: string) {
    this.queue = this.queue.filter((e) => !(e.kind === "message" && e.row.id === id));
  }

  /**
   * A notice row into the queue: its entry refreshed when queued, else ahead of every non-notice entry; `first` puts
   * it at the head either way (after any earlier hand-backs).
   */
  private placeNotice(row: MessageRow, first = false) {
    const existing = this.queue.find(
      (e): e is MessageEntry => e.kind === "message" && e.row.id === row.id,
    );
    if (existing) {
      existing.row = row;
      if (first) this.queue = [existing, ...this.queue.filter((e) => e !== existing)];
    } else {
      // `first`: after any earlier hand-backs, so two of them stay in the order they happened.
      const at = this.queue.findIndex((e) =>
        first ? !(isNotice(e) && e.row.notice === "viewport_handback") : !isNotice(e),
      );
      this.seen.add(row.id);
      this.queue.splice(at === -1 ? this.queue.length : at, 0, {
        kind: "message",
        row,
        from: "@brownie",
        fromKind: "system",
      });
    }
  }

  /**
   * I2 §7.3: records config change lines in the one pending `config_changed` notice (merged, sorted). Passive: it wakes
   * nothing and is held from the running process (see `flush`), so only the next process reads it. Never throws for a
   * terminated agent: its rows are rejected anyway.
   */
  recordConfigNotice(lines: string[]): Promise<void> {
    return this.run(async () => {
      if (this.terminationCommitted || !lines.length) return;
      await this.addNotice("config_changed", notices.configChanged(lines));
    });
  }

  /**
   * I7 §8.2: records an agent actor's change to one of this agent's reports in the one pending
   * `report_config_changed` notice for that report (merged, sorted). Passive like `recordConfigNotice`. Never throws
   * for a terminated agent.
   */
  recordReportNotice(reportId: string, by: string, lines: string[]): Promise<void> {
    return this.run(async () => {
      if (this.terminationCommitted || !lines.length) return;
      const report = await this.d.store.agentByIdSystem(reportId);
      if (!report) return;
      await this.addNotice(
        "report_config_changed",
        notices.reportConfigChanged({
          by,
          report: await this.d.store.principalMention(reportId),
          lines,
        }),
        reportId,
      );
    });
  }

  /**
   * I2 §7.3: the `config_changed` event, appended as a job so it is published in seq order with this runtime's other
   * events (an open Session shows it live). `changes` are `describeChanges` lines only: never a config value.
   */
  appendConfigChanged(by: string, changes: string[], requestedBy?: string): Promise<void> {
    return this.run(async () => {
      await this.append(null, {
        type: "config_changed",
        by,
        changes,
        ...(requestedBy ? { requestedBy } : {}),
      });
    });
  }

  /**
   * I2 §7.3: a `config_changed` row written through the store while this runtime was loading (its init may have read
   * the queue before that write committed). Re-read: queued, its entry is refreshed; unseen and still pending, queued.
   */
  adoptNotice(id: string): Promise<void> {
    return this.run(async () => {
      if (this.terminationCommitted) return;
      const queued = this.queue.some((e) => e.kind === "message" && e.row.id === id);
      if (this.seen.has(id) && !queued) return; // written (or rejected) meanwhile
      const row = await this.d.store.pendingJoined(id);
      if (!row) {
        // Merged away meanwhile (#360): a queued copy is stale.
        if (queued) {
          this.dropQueued(id);
          this.publishQueue();
        }
        return;
      }
      this.placeNotice(entryOf(row).row);
      this.publishQueue();
    });
  }

  /**
   * Browser spec §10: a browser start failed on the agent's proxy (a refused or missing password). One passive
   * `browser_start_failed` notice, refreshed by a later failure; it wakes nothing. Never for a terminated agent.
   */
  browserStartFailed(problem: BrowserStartProblem): Promise<void> {
    return this.run(async () => {
      if (this.terminationCommitted) return;
      await this.addNotice("browser_start_failed", notices.browserStartFailed(problem));
    });
  }

  /**
   * B3 §8.2: a restored session. The `session_restored` notice is queued and the session wakes with `unarchived`, resuming
   * its own session; `unarchived` isn't one of `ERRORED_WAKES`, so an errored session keeps the notice for its next wake.
   */
  restored(body: string): Promise<void> {
    return this.run(async () => {
      if (this.terminated || this.archived) return;
      // First in the queue (after any hand-back), so its batch opens with it (`toEnvelopes`).
      await this.addNotice("session_restored", body, undefined, { first: true });
      if (this.proc) await this.flushOrStop("flush after a restore failed");
      // An ex-main's restore always starts its process, errored or not, with whatever is queued (PL1: "Restoring…"
      // must end): its own attempt, whose failure ends it again.
      else if (this.agent.wasMainUntil) await this.beginAttempt("ex_main_restore", false);
      else await this.wakeToDeliver("unarchived", { attempts: false, inline: false });
      this.publishStatus();
    });
  }

  /**
   * Antigravity spec §3.1 (D38): the customizations this start's Docker home scrub removed, one passive `home_scrubbed`
   * notice (as the MCP notice). Never fails the start: a failure is logged.
   */
  homeScrubbedNotice(
    removed: readonly { path: string; adds: AgyCustomizationKind }[],
  ): Promise<void> {
    return this.run(async () => {
      if (this.terminationCommitted) return;
      await this.addNotice("home_scrubbed", notices.homeScrubbed(removed));
    }).catch((err) =>
      this.d.log.error({ err, agent: this.agent.handle }, "queuing the home scrub notice failed"),
    );
  }

  /** `addNotice` as its own job, then a flush (never starts a process). */
  postNotice(type: NoticeType, body: string): Promise<void> {
    return this.apiJob(async () => {
      await this.addNotice(type, body);
      await this.flush();
    });
  }

  /** I1 §7: one command queued for itself per agent: queued, or written with its turn still running. */
  private selfCommandPending(): boolean {
    return (
      this.queue.some((e) => (e.kind === "raw" || e.kind === "compact") && e.self) ||
      Boolean(this.selfCompact) ||
      (this.rawInFlight && this.rawSelf)
    );
  }

  /** `focus` is neutralised here (§5.1.3), so every caller is covered. */
  async compact(c: {
    focus?: string;
    /** The requester's mention, `<@ref>`. */
    by: string;
    userId?: string;
    clientMessageId?: string;
    self?: boolean;
  }): Promise<QueueItem> {
    const entry: CompactEntry = {
      kind: "compact",
      id: randomUUID(),
      by: c.by,
      createdAt: new Date(),
      ...(c.userId ? { userId: c.userId } : {}),
      ...(c.self ? { self: true } : {}),
      ...(c.focus ? { focus: neutraliseEnvelopeTags(c.focus) } : {}),
      ...(c.clientMessageId ? { clientMessageId: c.clientMessageId } : {}),
    };
    return this.apiJob(async () => {
      this.refuseTerminated();
      if (this.archived) throw new AgentArchivedError(this.agent.handle);
      if (c.self && this.selfCommandPending()) throw new SelfCommandPendingError();
      // A retry (a lost 202) returns the earlier dispatch and queues nothing, as for raw input.
      const retryKey =
        c.userId && c.clientMessageId ? `${c.userId}\0${c.clientMessageId}` : undefined;
      const dup = retryKey ? this.rawRetries.get(retryKey) : undefined;
      if (dup) return this.itemOf(dup);
      this.queue.push(entry);
      if (retryKey) this.rememberRetry(retryKey, entry);
      this.publishQueue();
      await this.wakeInline("compact");
      await this.flush();
      this.publishStatus(); // a compaction written now shows at once (U3 §6.1)
      return this.itemOf(entry);
    });
  }

  private rememberRetry(key: string, entry: RawEntry | CompactEntry): void {
    this.rawRetries.set(key, entry);
    if (this.rawRetries.size > RAW_RETRIES_KEPT) {
      const [oldest] = this.rawRetries.keys();
      if (oldest !== undefined) this.rawRetries.delete(oldest);
    }
  }

  /**
   * I1 §5.1: raw session input. The caller has classified and neutralised `text`. Held until no turn is open, written
   * as one user line with no envelope, and a barrier until its turn ends. A retry with the same sender and
   * `clientMessageId` returns the queued item.
   */
  async rawInput(c: {
    text: string;
    by: string;
    userId?: string;
    clientMessageId?: string;
    self?: boolean;
  }): Promise<QueueItem> {
    const entry: RawEntry = {
      kind: "raw",
      id: randomUUID(),
      text: c.text,
      by: c.by,
      createdAt: new Date(),
      ...(c.userId ? { userId: c.userId } : {}),
      ...(c.self ? { self: true } : {}),
      ...(c.clientMessageId ? { clientMessageId: c.clientMessageId } : {}),
    };
    return this.apiJob(async () => {
      this.refuseTerminated();
      if (this.archived) throw new AgentArchivedError(this.agent.handle);
      if (c.self && this.selfCommandPending()) throw new SelfCommandPendingError();
      // A retry (a lost 202) returns the earlier dispatch, queued, written or cancelled, and writes nothing.
      const retryKey =
        c.userId && c.clientMessageId ? `${c.userId}\0${c.clientMessageId}` : undefined;
      const dup = retryKey ? this.rawRetries.get(retryKey) : undefined;
      if (dup) return this.itemOf(dup);
      if (this.proc && !this.proc.raw) throw new CommandsUnsupportedError();
      this.queue.push(entry);
      if (retryKey) this.rememberRetry(retryKey, entry);
      this.publishQueue();
      await this.wakeInline("raw");
      // A process started just now that can't write raw input: take it back rather than drop it later.
      if (this.proc && !this.proc.raw) {
        this.queue = this.queue.filter((e) => e !== entry);
        if (retryKey) this.rawRetries.delete(retryKey);
        this.publishQueue();
        throw new CommandsUnsupportedError();
      }
      await this.flush();
      this.publishStatus();
      return this.itemOf(entry);
    });
  }

  /**
   * Stop (U3 §6.3, D1): takes the same hold as an urgent send, so a message sent right after it waits for the
   * interrupted turn's result instead of being absorbed by the aborting turn. A hold already set (a Stop or an urgent
   * send under way) makes it a no-op; a compaction is never interrupted (409 `compacting`, D5).
   */
  async interrupt(c: { by: string }): Promise<void> {
    return this.apiJob(async () => {
      this.refuseTerminated();
      if (this.archived) throw new AgentArchivedError(this.agent.handle);
      if (this.compactInFlight) throw new CompactingError();
      if (this.hold) return;
      // U3 §13.3 (review M1): a written command whose turn never opened has nothing to interrupt, and its turn_end may
      // never come; Stop ends its barrier so the queue moves again.
      if (this.proc && this.rawInFlight && !this.openTurnId) {
        this.rawInFlight = false;
        if (this.loop) this.loop.endedBadly = true; // a human Stop: no reminder for this loop
        await this.append(null, { type: "control", cmd: "interrupt", by: c.by });
        this.publishQueue();
        await this.flush();
        this.publishStatus();
        return;
      }
      // "Stop all background work": no turn is open but background tasks are, on a harness that can't stop one task on
      // its own (no `stop_task`). The cancel goes to the session; with no turn there is no hold to wait out.
      if (this.proc && !this.openTurnId && this.stopsBackgroundByCancel()) {
        try {
          await this.proc.control("interrupt");
        } catch (err) {
          if (err instanceof ProcessNotRunningError) throw new NoOpenTurnError();
          throw err;
        }
        await this.append(null, { type: "control", cmd: "interrupt", by: c.by });
        await this.flush();
        this.publishStatus();
        return;
      }
      if (!this.proc || !this.openTurnId) throw new NoOpenTurnError();
      try {
        await this.beginInterruptHold(c.by);
      } catch (err) {
        // The process is going away and its `exited` is not processed yet: there is nothing to interrupt (409).
        if (err instanceof ProcessNotRunningError) throw new NoOpenTurnError();
        throw err;
      }
    });
  }

  /** Viewport spec §5.1: a human holds the agent's browser, pausing or held. */
  takenOver(): boolean {
    return this.takeover !== undefined;
  }

  /** Viewport spec §6: the agent has an open handoff request (browser spec §4.2: it holds the browser awake). */
  requestOpen(): boolean {
    return this.openHandoff !== undefined;
  }

  /**
   * Viewport spec §5.2: a human takes over the agent's browser. Refused, in this order: an archived or terminated agent
   * (`agent_ended`), a takeover already on (`driver_present`), a live non-ambient background task without
   * `stopBackground` (`background_work`, with the list). Otherwise the takeover is set (`pausing`), `viewport_takeover`
   * is recorded, an open turn is interrupted (a compaction is waited for), and it is `held` once the agent is quiet:
   * at once when nothing is in progress. Never refused for a transitional state; it waits. The same driver's Stop and
   * take over while its takeover is still pausing upgrades it in place (`upgradeTakeover`) instead of `driver_present`.
   */
  beginTakeover(t: {
    by: string;
    name: string;
    stopBackground?: boolean;
    device?: string;
    requestId?: string;
  }): Promise<TakeoverState> {
    return this.apiJob(async () => {
      if (this.terminated || this.archived)
        throw new TakeoverRefusedError("agent_ended", `@${this.agent.handle} has ended.`);
      const on = this.takeover;
      if (on && on.by === t.by && t.stopBackground && on.phase === "pausing")
        return this.upgradeTakeover(on);
      if (on)
        throw new TakeoverRefusedError(
          "driver_present",
          `${on.name} already has @${this.agent.handle}'s browser.`,
        );
      if (this.nonAmbient() > 0 && !t.stopBackground)
        throw new TakeoverRefusedError(
          "background_work",
          `@${this.agent.handle} has background work running.`,
          this.liveBackground(),
        );
      const state: TakeoverState = {
        by: t.by,
        name: t.name,
        since: new Date(),
        phase: "pausing",
        skipped: [],
        ...(t.device ? { device: t.device } : {}),
        // The request this takeover answers: the one named, else the open one (viewport spec §6).
        ...((t.requestId ?? this.openHandoff?.id)
          ? { requestId: t.requestId ?? this.openHandoff?.id }
          : {}),
      };
      const proc = this.proc;
      const recorded = !(t.stopBackground && this.liveProc() && this.nonAmbient() > 0);
      if (!recorded) {
        // Stop and take over (D18): `viewport_takeover` is recorded once the tasks are gone (with what stopped), so a
        // `stop_failed` leaves no takeover in the log for boot reconcile to hand back.
        state.stopping = this.bg
          .view(() => undefined, false)
          .map(({ taskId, description }) => ({ taskId, description }));
        this.takeover = state;
      } else {
        // Set only once `viewport_takeover` is recorded: a failed append leaves no takeover that boot reconcile can't
        // close.
        await this.appendTakeover(state);
        this.takeover = state;
      }
      // Browser spec §6.5: cut as the takeover enters `pausing`, in this job, so no agent connection stays open even
      // while a turn is still being interrupted. A begin that fails below restores it (`abandonTakeover`).
      this.d.browser?.cut(this.agent.id);
      try {
        // A raw command whose turn never opened ends as Stop ends it (U3 §13.3); an open turn takes the interrupt hold.
        if (this.proc && this.rawInFlight && !this.openTurnId) {
          this.rawInFlight = false;
          this.rawAbandoned = true;
          await this.append(null, { type: "control", cmd: "interrupt", by: t.by });
        }
        await this.interruptForTakeover(t.by);
        if (proc && state.stopping) await this.stopTasksForTakeover(proc, state);
      } catch (err) {
        // The job fails (the process is stopped, the agent errored), so the takeover must not outlive it.
        if (this.takeover === state) await this.abandonTakeover(state, recorded);
        throw err;
      }
      const pausingFor = this.pausingFor();
      if (pausingFor) state.pausingFor = pausingFor;
      // Quiet at once (no process, errored, rate-limited or idle). A Stop and take over is held only by
      // `updateTakeover` (at the end of this job), which records it.
      else if (!state.stopping) state.phase = "held";
      this.notifyTakeover();
      this.publishQueue(); // queued items now read "paused"
      this.publishStatus();
      return { ...state };
    });
  }

  /**
   * Viewport spec §5.2, in `beginTakeover`'s job: the driver's Stop and take over while its own takeover is still
   * `pausing` moves that takeover onto the stop path in place: `stop_task` for each live non-ambient task, the same
   * 10 s timer, `held` once they stop. Its `viewport_takeover` is already recorded, so there is no second one, no
   * hand-back, notice or wake: once held the stop is recorded as `viewport_tasks_stopped`, and a `stop_failed` ends it
   * as a fresh one is ended and closes the row with `viewport_handback{stop_failed}`. A repeat while it is stopping, or
   * one with no task live (or no live process: it is quiet as soon as it starts or ends), returns the state unchanged.
   * A `held` takeover never upgrades (the caller refuses `driver_present`): it was held only once no task was live,
   * and a task started under it isn't worth a `stop_failed` that would end a takeover in use.
   */
  private async upgradeTakeover(state: TakeoverState): Promise<TakeoverState> {
    const proc = this.proc;
    if (state.stopping || !proc || !this.liveProc() || this.nonAmbient() === 0) return { ...state };
    state.stopping = this.bg
      .view(() => undefined, false)
      .map(({ taskId, description }) => ({ taskId, description }));
    state.upgraded = true;
    try {
      await this.stopTasksForTakeover(proc, state);
    } catch (err) {
      // As at begin: the job fails, so the takeover must not outlive it.
      if (this.takeover === state) await this.abandonTakeover(state, true);
      throw err;
    }
    return { ...state };
  }

  /**
   * Viewport spec §5.4: the human hands the browser back (or Cancel, an idle or dropped driver, a restart, the agent
   * ended). A no-op without a takeover. `viewport_handback` is recorded, the hand-back notice goes first in the queue
   * (none for `agent_ended`: archive and terminate send their own), the takeover is cleared (with the stop_task timer)
   * before anything is written, so the hand-back's own turn isn't interrupted, the Supervisor re-pumps, and then a
   * running agent flushes what was held while a hibernated one asks for a `viewport_handback` wake (as
   * `resumeAfterReset`); an errored agent isn't woken (`acceptsWake`), its notice waits. Listeners get `ended` last.
   */
  endTakeover(e: { by: string; reason: HandbackReason; note?: string }): Promise<void> {
    return this.apiJob(() => this.endTakeoverInJob(e));
  }

  /**
   * Viewport spec §5.6: archive and terminate end a takeover first, inside their own job, ahead of their `hibernated`
   * or `terminated` event: `viewport_handback{reason: agent_ended, by}`, with no notice, flush or wake (the agent gets
   * its archive or terminate notices); a no-op without a takeover. Then the open handoff request, with or without a
   * takeover, resolves as `agent_ended` (§6).
   */
  private async endTakeoverForEnd(by: string): Promise<void> {
    await this.endTakeoverInJob({ by, reason: "agent_ended" });
    // With or without a takeover, the open request ends with the agent (viewport spec §5.6).
    await this.resolveHandoff(by, "agent_ended");
    // Browser spec §4.6: archive and terminate close the browser and remove its container; the profile stays. Cut
    // first: the agent's process may still be alive, and an ended agent's browser is never restored (notifyTakeover).
    this.d.browser?.cut(this.agent.id);
    this.browserHook("remove", (b) => b.remove(this.agent.id, "ended"));
  }

  /**
   * Viewport spec §6.3: resolves the open handoff request through the service, which marks its Inbox item read and
   * tells the runtime (`handoffChanged`). Asks the service even when none is known here: the row is the truth. A
   * failure is logged and never holds a hand-back, archive or termination; the request then stays open.
   */
  private async resolveHandoff(by: string, resolution: "handed_back" | "agent_ended") {
    if (!this.d.handoffs) return;
    try {
      await this.d.handoffs.resolveOpen(this.agent.id, { by, resolution });
      this.openHandoff = undefined;
    } catch (err) {
      this.d.log.error({ err, agent: this.agent.handle }, "resolving the handoff request failed");
    }
  }

  /**
   * The handoff service, after each commit (viewport spec §6, D38): the agent's open request now, or none. Synchronous,
   * so it can be called from inside one of this agent's jobs (a hand-back resolving the request): the warm timer is
   * re-evaluated at once and the live status republished from a job of its own.
   */
  handoffChanged(open: OpenHandoff | undefined): void {
    this.openHandoff = open;
    this.updateWarmTimer();
    // Browser spec §4.2: an open request holds the browser awake; its end may let it sleep.
    this.browserHook("reevaluate", (b) => b.reevaluate(this.agent.id));
    void this.run(async () => this.publishStatus()).catch((err) =>
      this.d.log.error({ err, agent: this.agent.handle }, "publishing the handoff change failed"),
    );
  }

  /**
   * `request_handoff` (viewport spec §6.1), in this agent's job: the service's writes and the `handoff_requested` event
   * in one transaction (this job queue is the agent's only event writer), the event published after the commit.
   * Refused `agent_ended` (nothing written) once the agent is archived or terminated: a request queued behind an
   * archive's or a termination's stop would otherwise leave an open request on a dead agent. After the commit, still in
   * the job, the runtime takes `opened(out)` as its open request (the busy pin, the live status): a stop queued behind
   * it then resolves it, never the other way round.
   */
  recordHandoff<T>(
    event: Extract<AnyEvent, { type: "handoff_requested" }>,
    write: (tx: Tx) => Promise<T>,
    opened?: (out: T) => OpenHandoff,
  ): Promise<T> {
    return this.run(async () => {
      if (this.archived || this.terminated) throw new AgentEndedError(this.agent.handle);
      const { out, dto } = await this.d.store.transaction(async (tx) => {
        const out = await write(tx);
        const dto = await this.append(this.openTurnId, event, tx);
        return { out, dto };
      });
      this.d.bus.publish(this.agent.id, {
        type: "session_event",
        agent: this.agentRef,
        event: dto,
      });
      if (opened) {
        this.openHandoff = opened(out);
        this.updateWarmTimer();
        this.publishStatus();
      }
      return out;
    });
  }

  /**
   * "Drive here" (viewport spec §4.2): the driver moved the drive to another of their sockets. No hand-back, wake or
   * notice: only `viewport_driver_moved{by, from, to}` (the client's device labels) is recorded.
   */
  recordDriverMoved(m: { by: string; from?: string; to?: string }): Promise<void> {
    return this.run(async () => {
      await this.append(this.openTurnId, {
        type: "viewport_driver_moved",
        by: m.by,
        ...(m.from ? { from: m.from } : {}),
        ...(m.to ? { to: m.to } : {}),
      });
    });
  }

  /**
   * A take over that failed after it began: cleared and ended `cancelled`, every hold lifted, and, when its
   * `viewport_takeover` was recorded, closed with a best-effort `viewport_handback{cancelled}` (else boot closes it).
   */
  private async abandonTakeover(state: TakeoverState, recorded: boolean) {
    this.clearStopTaskTimer();
    this.takeover = undefined;
    this.slots.takeoverEnded(this.agent.id); // a wake queued behind the takeover goes ahead
    this.publishQueue(); // queued items no longer read "paused"
    this.publishStatus();
    this.notifyTakeover({ reason: "cancelled" });
    if (!recorded) return;
    await this.appendCancelledHandback(state).catch((err) =>
      this.d.log.error(
        { err, agent: this.agent.handle },
        "recording a failed takeover's end failed",
      ),
    );
  }

  /**
   * Closes a recorded takeover that never went ahead: `viewport_handback` by its driver, with no notice; `stop_failed`
   * for an upgraded takeover whose stop failed (or a fresh one that skipped turns, as their bound), else `cancelled`.
   */
  private async appendCancelledHandback(
    state: TakeoverState,
    reason: "cancelled" | "stop_failed" = "cancelled",
  ) {
    await this.append(this.openTurnId, {
      type: "viewport_handback",
      by: state.by,
      driver: state.by,
      from: state.since.toISOString(),
      to: new Date().toISOString(),
      reason,
      ...(state.requestId ? { requestId: state.requestId } : {}),
    });
  }

  /** `endTakeover`'s body, inside a job. */
  private async endTakeoverInJob(e: { by: string; reason: HandbackReason; note?: string }) {
    const t = this.takeover;
    if (!t) return;
    const to = new Date();
    const note = boundedHandbackNote(e.note);
    try {
      // Ended while a Stop and take over was still stopping: what did stop is gone for good (the notice names it).
      const stopped = t.stopping ? this.stoppedForTakeover(t) : [];
      if (stopped.length)
        await this.append(this.openTurnId, {
          type: "viewport_tasks_stopped",
          by: t.by,
          tasks: stopped,
          tookOver: false,
        });
      await this.append(this.openTurnId, {
        type: "viewport_handback",
        by: e.by,
        driver: t.by,
        from: t.since.toISOString(),
        to: to.toISOString(),
        reason: e.reason,
        ...(note ? { note } : {}),
        ...(t.requestId ? { requestId: t.requestId } : {}),
      });
    } catch (err) {
      // A driver can retry a hand-back, so it stays on; an archive or termination goes ahead regardless, and the
      // next boot closes the row left open (§5.7).
      if (e.reason !== "agent_ended") throw err;
      this.d.log.error({ err, agent: this.agent.handle }, "recording the takeover's end failed");
    }
    try {
      if (e.reason !== "agent_ended")
        await this.addNotice(
          "viewport_handback",
          notices.viewportHandback({
            driver: t.name,
            reason: e.reason,
            ...(e.note ? { note: e.note } : {}),
            from: t.since,
            to,
            stopped: this.stoppedForTakeover(t),
            skipped: t.skipped,
          }),
          undefined,
          { first: true },
        );
    } catch (err) {
      // Recorded as handed back, so the takeover ends regardless: a lost notice beats an agent held for good.
      this.d.log.error({ err, agent: this.agent.handle }, "hand-back notice failed");
    }
    // Spec §6.3: the open request resolves, except on `cancelled` (and `agent_ended`, which `endTakeoverForEnd`
    // resolves with or without a takeover). A `stop_failed` close never comes here (D43): the request stays open.
    if (e.reason !== "cancelled" && e.reason !== "agent_ended")
      await this.resolveHandoff(e.by, "handed_back");
    this.clearStopTaskTimer();
    this.takeover = undefined;
    this.slots.takeoverEnded(this.agent.id); // a wake queued behind the takeover goes ahead
    this.publishQueue(); // queued items no longer read "paused"
    if (e.reason !== "agent_ended") {
      if (this.proc) await this.flushOrStop("flush after the hand-back failed");
      else if (this.hasDeliverable()) await this.wakeFromJob("viewport_handback");
    }
    this.publishStatus();
    this.notifyTakeover({ reason: e.reason });
  }

  /**
   * What a takeover's Stop and take over stopped: as recorded once held, or, ended while still stopping, the tasks no
   * longer live.
   */
  private stoppedForTakeover(t: TakeoverState): string[] {
    if (!t.stopping) return t.stopped ?? [];
    const live = new Set(this.liveBackground().map((b) => b.taskId));
    return t.stopping.filter((s) => !live.has(s.taskId)).map((s) => s.description);
  }

  /** Fires on every phase change (and `pausingFor` change) and, with `ended`, when the takeover ends. */
  onTakeover(listener: (s: TakeoverState | undefined, ended?: TakeoverEnded) => void): () => void {
    this.takeoverListeners.add(listener);
    return () => this.takeoverListeners.delete(listener);
  }

  private async appendTakeover(state: TakeoverState, stoppedBackground?: string[]) {
    await this.append(this.openTurnId, {
      type: "viewport_takeover",
      by: state.by,
      ...(state.device ? { device: state.device } : {}),
      ...(state.requestId ? { requestId: state.requestId } : {}),
      ...(stoppedBackground ? { stoppedBackground } : {}),
    });
  }

  /**
   * Viewport spec §5.2 (D18): `stop_task` for each task, the process kept; `held` once none is live (`updateTakeover`),
   * refused `stop_failed` if any still is after `STOP_TASK_WAIT_MS`.
   */
  private async stopTasksForTakeover(proc: HarnessProcess, state: TakeoverState) {
    const timer: ReturnType<typeof setTimeout> = setTimeout(() => {
      if (this.stopTaskTimer !== timer) return;
      this.stopTaskTimer = undefined;
      void this.run(() => this.stopTasksTimedOut(state)).catch((err) =>
        this.d.log.error({ err, agent: this.agent.handle }, "stop and take over timeout failed"),
      );
    }, STOP_TASK_WAIT_MS);
    this.stopTaskTimer = timer;
    for (const { taskId } of state.stopping ?? []) {
      try {
        await proc.control("stop_task", taskId);
      } catch (err) {
        // The process is going away: its exit ends every task.
        if (!(err instanceof ProcessNotRunningError)) throw err;
        return;
      }
    }
  }

  private clearStopTaskTimer() {
    if (this.stopTaskTimer) clearTimeout(this.stopTaskTimer);
    this.stopTaskTimer = undefined;
  }

  /**
   * In a job, `STOP_TASK_WAIT_MS` after a Stop and take over: with a task still live the takeover is cleared and refused
   * `stop_failed` (no process stop: it could kill the browser). The tasks that did stop are gone for good, so they are
   * recorded (`viewport_tasks_stopped`), and the agent gets a passive notice naming them and the self-started turns the
   * takeover skipped (D33: `state.skipped`, the same turns boot would list from the rows).
   */
  private async stopTasksTimedOut(state: TakeoverState) {
    if (this.takeover !== state || !state.stopping || this.nonAmbient() === 0) return;
    const live = this.liveBackground();
    const liveIds = new Set(live.map((t) => t.taskId));
    const stopped = state.stopping.filter((t) => !liveIds.has(t.taskId)).map((t) => t.description);
    this.endStopFailed(live); // first: a failed write below must not leave the agent held
    let recorded: unknown;
    let noticed = false;
    try {
      noticed = await this.recordTasksStopped(state, stopped);
    } catch (err) {
      recorded = err;
    }
    // An upgraded takeover's row was recorded at its begin: closed here, after its tasks-stopped row (§5.7), even when
    // that row failed. Best effort, as `abandonTakeover`: else boot closes it. A fresh one that skipped turns and stopped
    // nothing gets the same closing row once its notice is queued, so a later boot notice (which starts after the last
    // hand-back or tasks-stopped row) doesn't list the turns this notice already did. With a stopped task its
    // tasks-stopped row, written with the notice, is that bound; and with no notice queued nothing may bound it, so a
    // later boot still lists the turns the agent never heard about.
    if (state.upgraded || (noticed && state.skipped.length > 0 && !stopped.length))
      await this.appendCancelledHandback(state, "stop_failed").catch((err) =>
        this.d.log.error({ err, agent: this.agent.handle }, "recording a stop_failed's end failed"),
      );
    try {
      if (recorded) throw recorded;
      await this.flush();
    } catch (err) {
      if (this.proc) await this.onJobFailure(this.proc, err);
      else this.d.log.error({ err, agent: this.agent.handle }, "stop_failed bookkeeping failed");
    }
  }

  /** The live non-ambient background tasks, as a takeover refusal names them. */
  private liveBackground(): TakeoverBackgroundTask[] {
    return this.bg
      .view(() => undefined, false)
      .map(({ taskId, description, kind }) => ({ taskId, description, kind }));
  }

  /**
   * What a refused Stop and take over did stop: the passive notice naming it and the turns the takeover skipped, and
   * `viewport_tasks_stopped` (none if nothing stopped), in one transaction, so the row (a bound for a later boot's list)
   * never lands without the notice, nor the notice without the row. Neither if nothing stopped or was skipped. True once
   * the notice is queued.
   */
  private async recordTasksStopped(state: TakeoverState, tasks: string[]): Promise<boolean> {
    if (!tasks.length && !state.skipped.length) return false;
    const body = notices.viewportTasksStopped({ name: state.name, tasks, skipped: state.skipped });
    const event = { type: "viewport_tasks_stopped", by: state.by, tasks, tookOver: false } as const;
    const { row, dto } = await this.d.store.transaction(async (tx) => {
      // Always a new row (`EventStore.createNotice`): a pending one from an earlier stop_failed keeps its content.
      const row = await this.d.store.insertNotice(
        { toAgentId: this.agent.id, notice: "viewport_tasks_stopped", body },
        tx,
      );
      const dto = tasks.length ? await this.append(this.openTurnId, event, tx) : undefined;
      return { row, dto };
    });
    if (dto)
      this.d.bus.publish(this.agent.id, {
        type: "session_event",
        agent: this.agentRef,
        event: dto,
      });
    this.placeNotice(row);
    this.publishQueue();
    return true;
  }

  /**
   * A Stop and take over refused `stop_failed` after it began, naming the tasks still live: the takeover is cleared and
   * every hold lifts.
   */
  private endStopFailed(background: TakeoverBackgroundTask[]) {
    this.clearStopTaskTimer();
    this.takeover = undefined;
    this.notifyTakeover({ refused: "stop_failed", background });
    this.slots.takeoverEnded(this.agent.id); // a wake queued behind the takeover goes ahead
    this.publishQueue(); // queued items no longer read "paused"
    this.publishStatus();
  }

  /**
   * An open turn under a takeover gets the interrupt hold; a compaction is never interrupted (D5). True when the
   * interrupt was sent.
   */
  private async interruptForTakeover(by: string): Promise<boolean> {
    if (!this.liveProc() || !this.openTurnId || this.hold || this.compactInFlight) return false;
    try {
      await this.beginInterruptHold(by);
      return true;
    } catch (err) {
      // The process is going away: its exit makes the agent quiet.
      if (!(err instanceof ProcessNotRunningError)) throw err;
      return false;
    }
  }

  /**
   * Viewport spec §5.3 (D33): what a self-started turn under a takeover is recorded as. `task` while a notification turn
   * is owed (one per finished task, so two tasks that finish together make two `task` turns); else `cron` when a cron is
   * live, named only when exactly one is (Claude's `turn_started` carries no input that names the cron); else `unknown`.
   * A notification Claude never delivers as its own turn stays owed until the 30 s bound (`armOwedBound`), so a cron
   * that fires within 30 s of the agent going idle then is recorded as `task`: the notice under-reports, never invents a
   * cron.
   */
  private selfStartedCause(taskOwed: boolean): {
    cause: "cron" | "task" | "unknown";
    cron?: { id: string; humanSchedule: string };
  } {
    if (taskOwed) return { cause: "task" };
    if (this.crons.size === 0) return { cause: "unknown" };
    const [only] = this.crons;
    if (this.crons.size !== 1 || !only) return { cause: "cron" };
    return { cause: "cron", cron: { id: only[0], humanSchedule: only[1].humanSchedule } };
  }

  /**
   * Viewport spec §5.2: what a pausing takeover still waits for, the first unmet condition in this order; undefined
   * when the agent is quiet. A batch written before the takeover counts as a turn: it is about to open one.
   */
  private pausingFor(): PausingFor | undefined {
    if (this.starting) return "start";
    // Spec §5.2: with no live process the agent is quiet at once. Its exit resets the turn state below, but `stopping`
    // outlives it, and a process that errored (`deadProc`, `failingProc`) keeps its stale start, turn and tasks until
    // an exit that may never come (stop_failed).
    if (!this.liveProc()) return undefined;
    if (!this.sessionStarted) return "start";
    if (
      !this.compactInFlight &&
      (this.openTurnId || this.rawInFlight || this.awaiting.length || this.inFlight.length)
    )
      return "turn";
    if (this.compactInFlight) return "compaction";
    if (this.stopping || this.restartNowPending) return "stop";
    if (this.nonAmbient() > 0) return "tasks";
    return undefined;
  }

  /** A process is left that hasn't errored: not one whose events are dropped (`deadProc`) or that is failing. */
  private liveProc(): boolean {
    const proc = this.proc;
    return Boolean(proc) && proc !== this.deadProc && proc !== this.failingProc;
  }

  /**
   * At the end of every job: a pausing takeover re-checks quiet. The first time it holds the phase moves to `held`
   * (nothing is appended, except for a Stop and take over: `viewport_takeover` with the tasks it stopped); the status is
   * published and the listeners told. Never throws.
   */
  private async updateTakeover() {
    const t = this.takeover;
    if (!t || t.phase === "held") return;
    const pausingFor = this.pausingFor();
    // A Stop and take over quiet already at its begin has no `pausingFor` yet, but still has to be recorded.
    if (pausingFor === t.pausingFor && !(pausingFor === undefined && t.stopping)) return;
    if (pausingFor === undefined && t.stopping && t.upgraded) {
      // Upgraded (`upgradeTakeover`): already recorded at its begin, so the stop gets its own row. A failed append
      // loses only that row: the takeover is on regardless, and the hand-back notice still names the tasks.
      this.clearStopTaskTimer();
      const tasks = t.stopping.map((s) => s.description);
      await this.append(this.openTurnId, {
        type: "viewport_tasks_stopped",
        by: t.by,
        tasks,
        tookOver: true,
      }).catch((err) =>
        this.d.log.error({ err, agent: this.agent.handle }, "recording a takeover's stop failed"),
      );
      if (this.takeover !== t) return;
      t.stopped = tasks;
      delete t.stopping;
    } else if (pausingFor === undefined && t.stopping) {
      this.clearStopTaskTimer();
      try {
        await this.appendTakeover(
          t,
          t.stopping.map((s) => s.description),
        );
      } catch (err) {
        // Not recorded, so not on: boot reconcile could never close it.
        this.d.log.error({ err, agent: this.agent.handle }, "recording a takeover failed");
        if (this.takeover !== t) return;
        this.endStopFailed([]);
        // The tasks did stop: best effort, as on the timeout.
        await this.recordTasksStopped(
          t,
          t.stopping.map((s) => s.description),
        ).catch((e) =>
          this.d.log.error({ err: e, agent: this.agent.handle }, "stop_failed bookkeeping failed"),
        );
        await this.flush().catch((e) =>
          this.d.log.error(
            { err: e, agent: this.agent.handle },
            "flush after a refused takeover failed",
          ),
        );
        return;
      }
      t.stopped = t.stopping.map((s) => s.description);
      delete t.stopping;
    }
    if (pausingFor === undefined) {
      t.phase = "held";
      delete t.pausingFor;
    } else t.pausingFor = pausingFor;
    this.notifyTakeover();
    this.publishStatus();
  }

  /**
   * A browser hook that may touch Docker (browser spec §4): fire and forget, so no job of this agent waits on it. A
   * failure is logged with the agent and its code only (never a message that could carry a path or a token).
   */
  private browserHook(
    what: "reevaluate" | "remove" | "sleep" | "settingOn" | "deleteProfile",
    fn: (b: BrowserPort) => Promise<void>,
  ) {
    const b = this.d.browser;
    if (!b) return;
    const failed = (err: unknown) =>
      this.d.log.warn(
        { agent: this.agent.handle, code: browserErrorCode(err) },
        `browser ${what} failed`,
      );
    try {
      fn(b).catch(failed);
    } catch (err) {
      failed(err);
    }
  }

  private notifyTakeover(ended?: TakeoverEnded) {
    const s = this.takeover ? { ...this.takeover } : undefined;
    // Browser spec §6.5: the cut holds while the takeover is on (from `pausing`); any end restores it, and the browser
    // sleeps if nothing else holds it (§4.2, P11).
    // An archived or terminated agent's browser stays cut: `endTakeoverForEnd` removes it next.
    if (s) this.d.browser?.cut(this.agent.id);
    else if (!this.archived && !this.terminated) {
      this.d.browser?.restore(this.agent.id);
      this.browserHook("reevaluate", (b) => b.reevaluate(this.agent.id));
    }
    for (const l of this.takeoverListeners) {
      try {
        l(s, ended);
      } catch (err) {
        this.d.log.error({ err, agent: this.agent.handle }, "takeover listener failed");
      }
    }
  }

  /**
   * Refreshes the row (renames, config edits, a credential change) and the archived flag. The caller
   * (`AgentRuntimes.refresh`) re-pumps the Supervisor's queue afterwards, so a credential change takes effect.
   */
  async reload(): Promise<void> {
    await this.run(async () => {
      const r = await this.d.store.agentByIdSystem(this.agent.id);
      if (r) {
        const moved = r.startedCredentialId !== this.agent.startedCredentialId;
        this.agent = r;
        this.archived = Boolean(r.archivedAt);
        // Never a plain assignment (S7 §8 step 1): a provisional latch must survive a refresh during the termination.
        if (r.terminatedAt && !this.terminationCommitted) this.markTerminated({ committed: true });
        if (moved && !this.terminated) await this.onCredentialChanged();
      }
      this.publishStatus();
    });
  }

  /**
   * Stop crons (S9 §10.3): a human stops the agent's in-session crons by hibernating its process, with the passive
   * `crons_stopped` notice waiting for its next wake. Idle: stops now; busy (or errored with a process, attempting,
   * rate-limited): stops at the first moment the agent isn't busy, the warm window not waited for; an apply-restart's
   * hibernate already under way is taken over. Anything else already stopping is refused.
   */
  stopCrons(by: string): Promise<{ status: "stopped" | "pending" }> {
    return this.apiJob(async () => {
      this.refuseTerminated();
      if (this.archived) throw new AgentArchivedError(this.agent.handle);
      const proc = this.proc;
      if (!proc || this.crons.size === 0) throw new StopCronsError("no_crons", this.agent.handle);
      if (proc === this.deadProc || proc === this.failingProc) {
        throw new StopCronsError("stopping", this.agent.handle);
      }
      if (this.stopping) {
        const a = this.afterExit;
        if (a?.kind !== "hibernate" || a.reason !== "apply_changes")
          throw new StopCronsError("stopping", this.agent.handle);
        // Takes the apply-restart's hibernate over, as a shutdown does: its exit records the stop, adds no
        // `restart_crons` notice, and wakes only for non-passive items.
        a.reason = "crons_stopped";
        a.by = by;
        this.restartPending = false; // `pendingWake` stays: the exit honours it (I7 §9.5)
        await this.addStopNotice(by);
        this.publishStatus();
        return { status: "stopped" as const };
      }
      if (this.stopNowAllowed()) {
        await this.stopCronsNow(by);
        this.publishStatus();
        return { status: "stopped" as const };
      }
      this.stopCronsPending = { by };
      this.publishStatus();
      return { status: "pending" as const };
    });
  }

  /** Idle in the sense of the Stop crons table: nothing open, nothing owed, not errored, attempting or paused. */
  private stopNowAllowed(): boolean {
    return !this.busy() && !this.errored && !this.attempting && !this.credentialPaused();
  }

  private async addStopNotice(by: string) {
    await this.addNotice(
      "crons_stopped",
      notices.cronsStopped({ by, crons: this.cronsList().map((c) => c.humanSchedule) }),
    );
  }

  /** In a job: the notice (from the crons live now), then the stop. */
  private async stopCronsNow(by: string) {
    await this.addStopNotice(by);
    if (this.beginHibernate("crons_stopped") && this.afterExit?.kind === "hibernate")
      this.afterExit.by = by;
  }

  /** The pending stop's trigger (the same moments as an apply-restart's): re-checked in its own job. */
  private queueStopCronsCheck() {
    if (this.stopCheckQueued) return;
    this.stopCheckQueued = true;
    void this.run(async () => {
      this.stopCheckQueued = false;
      const p = this.stopCronsPending;
      if (!p || this.terminated) return;
      const proc = this.proc;
      if (!proc || proc === this.deadProc || proc === this.failingProc || this.stopping) return;
      if (this.crons.size === 0) return this.cronsMayHaveEnded();
      if (!this.stopNowAllowed()) return;
      this.stopCronsPending = undefined;
      await this.stopCronsNow(p.by);
      this.publishStatus();
    }).catch((err: unknown) =>
      this.d.log.error({ err, agent: this.agent.handle }, "stopping the crons failed"),
    );
  }

  /** The crons reached zero before a pending stop ran: it is cleared and a restart it held back goes ahead. */
  private cronsMayHaveEnded() {
    if (!this.stopCronsPending || this.crons.size > 0) return;
    this.stopCronsPending = undefined;
    this.maybeRestart();
    this.publishStatus();
  }

  /**
   * Applies config changes at the next safe moment: stop the process gracefully and resume the same session on
   * the next start, whose prepareStart reloads everything from the DB. A no-op when no process is running.
   * `changes` (I2 §7.3) are the lines the restart applies, shown as `restartChanges` until the process exits; callers
   * that restart for other reasons (credential, grants, manager) pass none. `wake` is I7's self-edit (§9.5): when a restart ends up pending the
   * agent is woken after it with `config_continue`, no human message needed; a `current` that finds no difference
   * leaves neither.
   * `current` (I2 §7.2, I5 §8.2) reads the agent's effective doc and Library now (a fresh row through the resolver); undefined when it can't
   * be read. It is called here, in the job, so the decision always compares what the process started with against the
   * latest committed config, never against a doc a caller computed from rows read earlier: a request issued from stale
   * reads can't cancel a restart a newer change needs. The restart happens only when `describeChanges(started,
   * current)` is non-empty, and those lines are what it applies: a start already on the latest config restarts nothing,
   * and two edits that cancel out restart nothing. An unreadable config (a broken agent.yaml or another config file) leaves what is
   * pending as it is: the next start fails closed anyway.
   * The config lines are kept apart from other causes and replaced on every `current` request. When they become empty
   * and no other cause is pending, the pending restart is dropped.
   */
  async requestRestart(
    opts: {
      changes?: string[];
      wake?: boolean;
      current?: () => Promise<ConfigSnapshot | undefined>;
      /** The browser's proxy changed (browser spec §9): with no process, the browser sleeps now. */
      browserProxyChanged?: boolean;
    } = {},
  ): Promise<void> {
    await this.run(async () => {
      const now = opts.current ? await opts.current() : undefined;
      const browserWasOn = this.browserLastOn;
      if (now) this.browserLastOn = browserOn(now.doc);
      if (now) this.dockerOn = dockerSettingOn(now.doc);
      // The setting on (again): an `off` its last remove left reads sleeping, so the Browser view opens and Take over
      // starts it.
      if (now && this.browserLastOn && !this.terminated)
        this.browserHook("settingOn", async (b) => void (await b.settingOn?.(this.agent.id)));
      // Not running (or already going away): the next start reads the new values anyway.
      if (
        this.proc &&
        this.proc !== this.deadProc &&
        this.proc !== this.failingProc &&
        !this.stopping &&
        !this.terminated
      ) {
        this.dropClearedRestart();
        if (opts.current && this.started) {
          if (!now) {
            this.publishStatus();
            return;
          }
          this.configChanges = describeChanges(this.started, now);
          if (!this.configChanges.length && !this.otherRestartCause) {
            this.restartPending = false;
            this.pendingWake = false;
            this.publishStatus();
            return;
          }
        } else {
          this.otherRestartCause = true;
          for (const c of opts.changes ?? []) this.pendingChanges.add(c);
        }
        this.restartPending = true;
        if (opts.wake) this.pendingWake = true;
        this.maybeRestart();
        // Still waiting (busy): leave a timeline row, once per pending restart, so the wait is visible everywhere.
        if (this.restartPending && this.pendingChanges.has(CREDENTIAL_CHANGED) && !this.stopping)
          await this.noteCredentialPending();
      } else if (now && browserWasOn !== false && !this.browserLastOn && !this.terminated) {
        // No process to restart (asleep, or already going away): the setting off applies now (spec §4.6). Unknown (no
        // start or config read since boot) counts as on: removing a browser that has no container only sets it off.
        // The setting off wins over a takeover or an open request by design, as at boot reconcile.
        this.browserHook("remove", (b) => b.remove(this.agent.id, "setting_off"));
      } else if (opts.browserProxyChanged && this.browserLastOn !== false && !this.terminated) {
        // A proxy change with no process (spec §9): the browser may still run on the old proxy (a person's hold kept
        // it up), so it sleeps now; refused by that hold, the manager runs it when the hold clears, even if the agent
        // has woken by then. The next start rewrites proxy.conf.
        this.browserHook("sleep", async (b) => void (await b.sleep(this.agent.id, "config")));
      }
      this.publishStatus();
    });
  }

  private credentialPendingNoted = false;
  private async noteCredentialPending() {
    if (this.credentialPendingNoted) return;
    this.credentialPendingNoted = true;
    await this.append(null, { type: "restart_pending", cause: "credential" });
  }

  /** A cleared restart (stop, exit, takeover) leaves nothing of its causes behind. */
  private dropClearedRestart() {
    if (this.restartPending) return;
    this.pendingWake = false;
    this.otherRestartCause = false;
    this.configChanges = [];
    this.pendingChanges.clear();
  }

  /** In a job: a restart when idle for a cause other than a config diff (`requestRestart` without `current`, for jobs). */
  private markRestartPending(changes: string[]) {
    this.dropClearedRestart();
    this.otherRestartCause = true;
    for (const c of changes) this.pendingChanges.add(c);
    this.restartPending = true;
    this.maybeRestart();
  }

  /**
   * Restart now (I7 §9.2), for agents and humans: one check table, the first match deciding, run in an API job. The
   * errored rows (1, 5, 6) come before the starting and stopping rows (2-4) because a `stop_failed` agent keeps
   * `deadProc` set and `stopping` true. Never call a public runtime method in here: each is its own job, and jobs are
   * serial, so it would wait on itself. `by` is the requester's mention. `changes` are the caller's `describeChanges` lines, `null`
   * when its resolver failed. `runnerOff` is the reason the runner of record is turned off (`AgentRuntimes.runnerTurnedOff`).
   */
  restartNow(r: {
    by: string;
    force: boolean;
    changes: string[] | null;
    runnerOff?: string | undefined;
  }): Promise<RestartOutcome> {
    return this.apiJob(async () => {
      const { by } = r;
      const handle = this.agent.handle;
      this.refuseTerminated();
      if (this.archived) throw new AgentArchivedError(handle);
      this.refuseWhileTakenOver();
      if (this.errored) {
        if (this.errorKind === "resume_unrecoverable")
          throw new RecoveryRefusedError(
            "resume_unrecoverable",
            `@${handle}'s conversation can't be resumed. A person must start it over.`,
          );
        return this.restartErrored(by, r.runnerOff);
      }
      const proc = this.proc;
      if (this.starting || this.attempting || (proc && !this.sessionStarted))
        throw new RecoveryRefusedError("starting", `@${handle} is starting; try again shortly.`);
      // `stopping` outlives the exit (a fresh start resets it), so it only counts while a process is left.
      if (proc && (this.stopping || proc === this.deadProc || proc === this.failingProc))
        throw new RecoveryRefusedError("stopping", `@${handle} is stopping; try again shortly.`);
      if (this.compactInFlight)
        throw new RecoveryRefusedError(
          "compacting",
          `@${handle} is compacting; try again when it finishes.`,
        );
      if (!proc) return { status: "not_running" as const };
      if (this.restartNowPending) {
        // A cut restart is already under way: the later caller's name and changes win; nothing more to start.
        this.restartNowPending = { by, changes: r.changes };
        return { status: "restarting" as const };
      }
      const lost = this.lostSnapshot();
      const hasLost = lost.tasks.length > 0 || lost.crons.length > 0;
      if (hasLost && !r.force) {
        const data = {
          tasks: lost.tasks.map((t) => t.description || t.taskId),
          crons: lost.crons.map((c) => c.humanSchedule),
        };
        throw new RecoveryRefusedError("lost_work", lostWorkMessage(handle, data), data);
      }
      const turnWork = Boolean(
        this.openTurnId || this.awaiting.length || this.rawInFlight || this.hold,
      );
      if (turnWork || hasLost) {
        // Rows 9 and 10 start a process again.
        if (r.runnerOff) throw new RecoveryRefusedError("runner_off", r.runnerOff);
        await this.beginCutRestart(by, r.changes);
        this.publishStatus();
        return { status: "restarting" as const };
      }
      if (this.owedNotifications > 0) {
        this.markRestartPending(r.changes ?? []);
        this.publishStatus();
        return {
          status: "restart_pending" as const,
          note: `@${handle} restarts in a moment, once a finished task's result is delivered.`,
        };
      }
      // Row 12: an idle restart is a hibernate; the next start reads the latest config.
      if (!this.beginHibernate("apply_changes")) {
        // Refused (a batch still in flight): same as row 11, restart once it is delivered.
        this.markRestartPending(r.changes ?? []);
        this.publishStatus();
        return {
          status: "restart_pending" as const,
          note: `@${handle} restarts in a moment, once its current messages are delivered.`,
        };
      }
      if (r.changes?.length)
        await this.addNotice("config_changed", notices.configChanged(r.changes));
      this.publishStatus();
      return { status: "restarted_idle" as const };
    });
  }

  /**
   * Rows 9 and 10 (spec §9.2.1 steps 1 to 3), inside the job: hold every write, then interrupt the open turn, wait for
   * the turn an `awaiting` batch is still to start, or stop at once (no turn work, or a raw command whose turn may
   * never come). The stop itself is `beginRestartNowStop`, from the first release point.
   */
  private async beginCutRestart(by: string, changes: string[] | null) {
    this.restartNowPending = { by, changes };
    this.armRestartNowFallback();
    try {
      await this.cutRestartSteps(by);
    } catch (err) {
      // Never leave the write hold set: nothing would release it.
      this.clearRestartNow();
      await this.clearTurnCut(); // no restart cuts the turn (the exit of a process going away records its own)
      if (this.attempting && this.attemptReason === "restart" && !this.stopping) {
        this.attempting = false; // `markAttempting` ran but no stop began, so no exit will clear it
        this.attemptReason = undefined;
        await this.d.store.setAttempting(this.agent.id, false).catch(() => undefined);
        this.publishStatus();
      }
      throw err;
    }
  }

  private async cutRestartSteps(by: string) {
    if (this.openTurnId) {
      // Task 15b: the interrupt closes the turn row, so the journal is what says this restart cut a turn short.
      await this.markTurnCut();
      if (this.hold) return; // a Stop's or an urgent send's hold is reused, not replaced
      try {
        await this.beginInterruptHold(by);
      } catch (err) {
        if (!(err instanceof ProcessNotRunningError)) throw err;
        // The process is going away and its `exited` isn't processed yet.
        throw new RecoveryRefusedError(
          "stopping",
          `@${this.agent.handle} is stopping; try again shortly.`,
        );
      }
      return;
    }
    if (this.awaiting.length) return; // `turn_started` interrupts, or the fallback stops
    await this.beginRestartNowStop();
  }

  /** The bound on a cut restart: if no release point fired within `holdTimeoutMs`, stop anyway (spec §9.2.1 step 2). */
  private armRestartNowFallback() {
    if (this.restartNowFallback) clearTimeout(this.restartNowFallback);
    const timer: ReturnType<typeof setTimeout> = setTimeout(() => {
      void this.run(async () => {
        if (this.restartNowFallback !== timer) return;
        this.restartNowFallback = undefined;
        if (!this.restartNowPending) return;
        try {
          await this.beginRestartNowStop();
        } catch (err) {
          if (this.proc) await this.onJobFailure(this.proc, err);
          else this.d.log.error({ err, agent: this.agent.handle }, "cut restart fallback failed");
        }
        this.publishStatus();
      }).catch((err) =>
        this.d.log.error({ err, agent: this.agent.handle }, "cut restart fallback job failed"),
      );
    }, this.d.holdTimeoutMs ?? 10_000);
    this.restartNowFallback = timer;
  }

  private clearRestartNow() {
    this.restartNowPending = undefined;
    if (this.restartNowFallback) clearTimeout(this.restartNowFallback);
    this.restartNowFallback = undefined;
  }

  /**
   * Spec §9.2.1 step 3, inside a job: the stop of a cut restart, from the first of `turn_end`, the interrupt hold's
   * timeout and the fallback. Does nothing when a stop is already under way (an archive or shutdown that began
   * meanwhile wins). The exit makes the attempt and its wake (`markAttempting`).
   */
  private async beginRestartNowStop(): Promise<void> {
    const pending = this.restartNowPending;
    const proc = this.proc;
    if (
      !pending ||
      !proc ||
      this.terminated ||
      this.stopping ||
      proc === this.deadProc ||
      proc === this.failingProc
    ) {
      // Known gap (PR 3 review, minor 3): when only a provisional `terminated` latch is the reason and the
      // termination then fails (`unmarkTerminated`), the restart the caller was told about is dropped. Rare
      // (spawned agents, failed TTL or terminate), so accepted.
      if (!this.stopping) {
        this.clearRestartNow();
        await this.clearTurnCut(); // no restart: a later exit or boot must not nudge for it
      }
      return;
    }
    if (this.restartNowFallback) clearTimeout(this.restartNowFallback);
    this.restartNowFallback = undefined;
    await this.markAttempting("restart");
    if (this.openTurnId) await this.markTurnCut(); // the fallback stops with the turn still open
    const lost = this.lostSnapshot(); // fresh: tasks started during the interrupt window are killed too (T4)
    await this.append(null, { type: "control", cmd: "restart", by: pending.by });
    // A batch written with no turn open whose turn never started was marked delivered by its write and would be
    // dropped by the exit: back to pending and the head of the queue, since a duplicate beats a lost message.
    if (!this.openTurnId && this.awaiting.length) {
      const batches = this.awaiting;
      this.awaiting = [];
      await this.d.store.markPending(batches.flatMap((b) => b.ids));
      this.queue.unshift(...batches.flatMap((b) => b.entries));
    }
    // Task 15b: the nudge leads the restart's notice; the exit refreshes this row, never adds a second.
    if (this.turnCut)
      await this.addNotice("turn_cut_off", notices.turnCutOff({ ambient: this.bg.ambientLive() }));
    await this.addNotice(
      "restart_applied",
      notices.restartApplied({
        by: pending.by,
        changes: pending.changes,
        tasks: lost.tasks.map((t) => t.description || t.taskId),
        crons: lost.crons.map((c) => c.humanSchedule),
        cutOff: this.turnCut,
        ambient: this.bg.ambientLive(),
      }),
    );
    this.beginForceStop({ kind: "restart", by: pending.by }, { graceMs: 3000, termWaitMs: 10_000 });
  }

  /**
   * Row 6, Restart of an errored agent (spec §9.7): the restart notice, `control{restart}`, then one attempt. A process
   * left is force-stopped and its exit makes the wake; a `stop_failed` agent gets one more escalation try first (§9.6).
   */
  private async restartErrored(by: string, runnerOff: string | undefined) {
    this.refuseRecoveryWhileAttempting();
    if (runnerOff) throw new RecoveryRefusedError("runner_off", runnerOff);
    this.refuseWhileStopping();
    const lost = this.proc ? this.lostSnapshot() : { tasks: [], crons: [] };
    const cut = Boolean(this.proc && this.openTurnId);
    if (cut) {
      await this.markTurnCut();
      // Task 15b: the nudge leads the restart notice; the exit refreshes this row, never adds a second.
      await this.addNotice("turn_cut_off", notices.turnCutOff({ ambient: this.bg.ambientLive() }));
    }
    await this.addNotice(
      "restart",
      notices.restart({
        by,
        tasks: lost.tasks.map((t) => t.description || t.taskId),
        crons: lost.crons.map((c) => c.humanSchedule),
        ambient: !cut && Boolean(this.proc) && this.bg.ambientLive(), // else turn_cut_off says it
      }),
    );
    await this.append(null, { type: "control", cmd: "restart", by });
    if (this.stopFailed()) await this.retryStopFailed(by);
    else if (this.proc) {
      await this.markAttempting("restart");
      this.beginForceStop({ kind: "restart", by }, { graceMs: 0, termWaitMs: 3000 });
    } else await this.beginAttempt("restart", false);
    this.publishStatus();
    return { status: "restarting" as const };
  }

  /**
   * Start over (spec §6.2), only after a failed resume: the broken conversation moves to an ended session
   * (`moveToEndedSession`, after a failed process has exited), then, as before: drop the pending notices (they describe
   * the old conversation), clear errored, and make pending human messages the new conversation's first turn (one attempt).
   */
  startOver(r: { by: string; byId: string }): Promise<{ endedSession: string }> {
    return this.apiJob(async () => {
      this.refuseTerminated();
      if (this.archived) throw new AgentArchivedError(this.agent.handle);
      // D60: a session's harness session is its fork of the parent's; a blank one would lose that context.
      if (this.agent.kind === "session")
        throw new RecoveryRefusedError("reset_not_allowed", SESSION_RESET_REFUSED);
      this.refuseWhileTakenOver();
      this.refuseRecoveryWhileAttempting();
      if (
        !this.errored ||
        (this.errorKind !== "resume" && this.errorKind !== "resume_unrecoverable")
      )
        throw new RecoveryRefusedError(
          "reset_not_allowed",
          `@${this.agent.handle} can only start over while its conversation can't be resumed.`,
        );
      this.refuseWhileStopping();
      const moveToEnded = this.d.moveToEndedSession;
      if (!moveToEnded) throw new Error("Start over isn't wired in this runtime");
      const { by, byId } = r;
      let timedOut = false;
      if (this.proc) {
        // The failed start's process is still exiting: the move waits for its exit (spec §6.2: main has no open turn and
        // its file is no longer written). Its exit job runs after this one, with the intent set below.
        const exited = this.beginForceStop(
          { kind: "failed_start" },
          { graceMs: 0, termWaitMs: 3000 },
        );
        timedOut = (await exited?.catch(() => undefined))?.timedOut ?? false;
      }
      // Steps 1 and 2. A failure leaves main errored and unchanged (the stop's intent is `failed_start`: no wake).
      const { ex: ended, marker } = await moveToEnded(
        this.agent,
        { id: byId, mention: by },
        { skipFile: timedOut },
      );
      this.d.bus.publish(this.agent.id, {
        type: "session_event",
        agent: this.agentRef,
        event: marker,
      });
      await this.d.store.deletePendingNotices(this.agent.id);
      // Written to a failing start but never confirmed: still pending rows, so they are gone too (but a form's outcome).
      const dropped = (e: Entry) =>
        isNotice(e) && !SESSION_PROOF_NOTICES.includes(e.row.notice as NoticeType);
      this.queue = this.queue.filter((e) => !dropped(e));
      this.inFlight = this.inFlight
        .map((b) => b.filter((e) => !dropped(e)))
        .filter((b) => b.length > 0);
      this.publishQueue();
      this.forgetDroppedReminder();
      this.errored = false;
      this.lastError = undefined;
      this.errorKind = undefined;
      await this.d.store.clearErrored(this.agent.id);
      const humans = this.queue.some((e) => e.kind === "message") || this.inFlight.length > 0;
      if (this.proc) {
        // The failed start's process is exiting: its exit makes the wake.
        if (humans) {
          await this.markAttempting("reset");
          this.afterExit = { kind: "restart", by };
        }
      } else if (humans) await this.beginAttempt("reset", false);
      // After the attempt began: a failed forward must not leave the pending human messages without one. The reset is
      // done, so the failure is logged rather than failing the human's call.
      await this.forwardRecovered().catch((err: unknown) =>
        this.d.log.error({ err, agent: this.agent.handle }, "forwarding recovered failed"),
      );
      this.publishStatus();
      return { endedSession: ended.ref };
    });
  }

  /**
   * S7 §8 step 1, synchronous: nothing sends, wakes, starts, restarts, compacts or writes from here on. A provisional
   * latch (`committed: false`, set before the termination's transaction) keeps arriving rows queued rather than
   * rejected and doesn't show as terminated. The committed one drops what was queued (the transaction rejected it)
   * and ends any attempt (the transaction cleared `attempting`). No Supervisor call: `acceptsWake()` is now false,
   * and the Supervisor drops ineligible entries when it grants.
   */
  markTerminated(o: { committed: boolean }): void {
    if (!o.committed) {
      this.provisionalLatches += 1;
      this.restartPendingAtLatch ||= this.restartPending;
      this.pendingWakeAtLatch ||= this.pendingWake;
    }
    this.terminated = true;
    this.restartPending = false;
    this.pendingWake = false;
    if (o.committed && !this.terminationCommitted) {
      this.terminationCommitted = true;
      this.provisionalLatches = 0;
      this.restartPendingAtLatch = false;
      this.pendingWakeAtLatch = false;
      const dropped = this.queue.flatMap((e) => (e.kind === "message" ? [e.row.id] : []));
      this.queue = [];
      this.attempting = false;
      this.attemptReason = undefined;
      this.attemptOwedAtExit = undefined;
      this.publishQueue();
      // A row committed after the transaction's reject-pending update but handed over during the provisional window
      // was only queued in memory: reject it in the DB too (spec §8, "Pending messages vs. rejection").
      if (dropped.length)
        void this.run(async () => {
          for (const id of dropped) this.chatChanged([await this.d.store.markRejected(id)]);
        }).catch((err: unknown) =>
          this.d.log.error({ err, agent: this.agent.handle }, "rejecting dropped rows failed"),
        );
    }
    this.clearOwedBound();
    this.updateWarmTimer();
    this.publishStatus();
  }

  /**
   * S7 §8 step 2 on failure: the provisional latch is undone (a committed one never is), once no other termination is
   * still in flight. What arrived meanwhile is delivered normally: a running process flushes it, otherwise a
   * `queued_items` wake is requested; an apply-restart the latch cancelled and the owed-notification bound come back.
   * Not undone: an exit that happened during the window took the terminate path (the container removed, the
   * journal reaped, no wake); the next wake starts the agent again as usual.
   */
  unmarkTerminated(): void {
    if (this.terminationCommitted || !this.terminated) return;
    this.provisionalLatches = Math.max(0, this.provisionalLatches - 1);
    if (this.provisionalLatches > 0) return;
    this.terminated = false;
    const restart = this.restartPendingAtLatch;
    const wake = this.pendingWakeAtLatch;
    this.restartPendingAtLatch = false;
    this.pendingWakeAtLatch = false;
    this.publishStatus();
    void this.run(async () => {
      if (this.terminated) return; // latched again meanwhile
      if (restart && this.proc && this.proc !== this.deadProc && !this.stopping) {
        this.restartPending = true;
        this.pendingWake = wake;
      }
      this.armOwedBound();
      if (this.proc) await this.flushOrStop("flush after a failed termination failed");
      else if (this.hasDeliverable()) await this.wakeFromJob("queued_items");
      this.maybeRestart();
      this.publishStatus();
    }).catch((err: unknown) =>
      this.d.log.error(
        { err, agent: this.agent.handle },
        "delivering after a failed termination failed",
      ),
    );
  }

  isTerminated(): boolean {
    return this.terminated;
  }

  /**
   * S7 §8 step 3, as a job: the `terminated` event (once), then a forced stop whose exit (step 4) removes the container
   * or reaps the journal and releases the slot. With no process, step 4 runs now. A process left by a failed stop
   * (`stop_failed`) gets one more escalation, as Restart does. Never awaited from inside another job.
   */
  terminateStop(by: string): Promise<void> {
    return this.run(async () => {
      await this.endTakeoverForEnd(by); // viewport spec §5.6: the hand-back comes before `terminated`
      // Runners spec §8.1: a terminated agent's volumes go, its browser profile too (after the remove, in the
      // manager's order). Archive keeps it: an archived agent can come back, logged in.
      this.browserHook("deleteProfile", async (b) => void (await b.deleteProfile?.(this.agent.id)));
      await this.ensureTerminatedEvent(by);
      const proc = this.proc;
      if (proc && proc !== this.deadProc)
        this.beginForceStop({ kind: "terminate", by }, { graceMs: 0, termWaitMs: 3000 });
      else if (proc) {
        this.stopping = true;
        this.afterExit = { kind: "terminate", by };
        await this.escalateNow(proc, { removeOnFailure: true });
      } else await this.finishTerminationWithoutProcess();
      this.publishStatus();
    });
  }

  /** Inside a job (or at boot, before any job): appends `terminated{by}` unless the agent already has one. */
  async ensureTerminatedEvent(by: string): Promise<void> {
    if (await this.d.store.hasTerminatedEvent(this.agent.id)) return;
    await this.append(null, { type: "terminated", by });
  }

  /** S7 §8 step 4 with no process: the container removal or the journal reap, then the slot goes back. */
  private async finishTerminationWithoutProcess() {
    if (await this.terminationCleanup()) this.slots.release(this.agent.id);
  }

  /**
   * S7 §10.3 step 1, as a job (serialized with wakes and starts): whether the TTL may reap this agent now. Only with no
   * process (not starting, running or stopping), no queued or granted wake, no credential pause, no takeover, not
   * terminated, and the row's `last_activity_at` still before `cutoff`. When all hold, the provisional latch is set
   * here, inside the job, so no wake can start a process between this check and the termination's transaction. The
   * caller then runs `TerminateService.terminate(…, { latched: true })` outside this agent's jobs.
   */
  reaperCheck(cutoff: number): Promise<boolean> {
    return this.run(async () => {
      if (!this.reapable()) return false;
      const row = await this.d.store.agentByIdSystem(this.agent.id);
      if (
        row?.kind !== "ephemeral" ||
        row.terminatedAt ||
        row.archivedAt ||
        row.rateLimitNoticeOwed ||
        Math.max(row.lastActivityAt.getTime(), this.activityRecorded ?? 0) >= cutoff
      )
        return false;
      if (!this.reapable()) return false; // anything that changed while the row was read
      this.markTerminated({ committed: false });
      return true;
    });
  }

  private reapable(): boolean {
    return !(
      this.terminated ||
      this.archived ||
      this.noStart ||
      this.slots.closing() ||
      this.proc ||
      this.starting ||
      this.stopsInProgress > 0 ||
      this.slots.isQueued(this.agent.id) ||
      this.credentialPaused() ||
      this.takeover !== undefined || // viewport spec §5.1: a human holds its browser (busy), even with no process
      // Rows waiting for delivery to an agent that would be woken for them (a message, a notice, a compact, a report's
      // waking fact): the termination would reject them, so wait for the delivery. Passive items alone (peer events,
      // passive facts) never wake an agent and don't hold it; an errored agent's rows wait for a human's Restart, and an
      // errored agent is reaped (spec §10.3).
      (this.queue.some((e) => !isPassive(e)) && this.acceptsWake("queued_items"))
    );
  }

  /**
   * S7 §8 step 5 and §10.3 step 2, as a job: the sweep's pass over a terminated agent. First a missing `terminated`
   * event is appended (a crash after the commit). A stop still under way (a live process, a start, a `stop()`) is never
   * stuck: "still", nothing done. A process a failed stop left gets one more escalation (its exit cleans up). With no
   * process, a `stop_failed` agent, a journal that names processes, or (Docker) a workload still listed for it gets
   * the cleanup again: the journal reap or the workload removal; on success the slot goes back. "none": nothing was
   * left. `listedOn`: the runners whose listing this sweep shows a workload of this agent on (a container labelled
   * for it, or the sidecar or volumes a failed removal left), so it is removed there whatever runner the agent last
   * ran on (the row may have changed since).
   */
  sweepStuck(o: { listedOn?: Runner[] } = {}): Promise<"none" | "cleared" | "still"> {
    return this.run(async () => {
      const row = await this.d.store.agentByIdSystem(this.agent.id);
      if (!row?.terminatedAt) return "none";
      if (!this.terminationCommitted) this.markTerminated({ committed: true });
      const by = await this.d.store.terminatorMentionOf(row.terminatedBy);
      await this.ensureTerminatedEvent(by);
      this.containerListed = Boolean(o.listedOn?.length);
      const proc = this.proc;
      if (this.stopsInProgress > 0 || this.starting || (proc && proc !== this.deadProc))
        return "still";
      if (proc) {
        // The process a failed stop left (stop_failed): one more escalation, as terminateStop does.
        this.stopping = true;
        this.afterExit = { kind: "terminate", by };
        await this.escalateNow(proc, { removeOnFailure: true, sweep: true });
        this.publishStatus();
        return "still";
      }
      const j = row.runtimeJournal;
      this.recordedRunnerId = j?.runnerId;
      const stuck =
        Boolean(o.listedOn?.length) ||
        this.stopFailed() ||
        row.errorKind === "stop_failed" ||
        Boolean(j?.proc || j?.descendants?.length);
      // Nothing is left when nothing is stuck and every runner it may have run on keeps nothing Brownie made once its
      // process ended (a "user" home: This machine's Host). Otherwise (Docker) the removal finds a container still
      // listed for it (running or stopped), or none.
      const runners = this.cleanupRunners();
      if (
        !stuck &&
        runners.length &&
        runners.every((r) => r.isolation.capabilities.home === "user")
      )
        return "none";
      const r = await this.terminationCleanup({ listedOn: o.listedOn });
      if (!r) return "still";
      this.containerListed = false; // removed (or none was left)
      if (!stuck && !r.done) return "none";
      this.slots.release(this.agent.id);
      this.publishStatus();
      return "cleared";
    });
  }

  /**
   * The runner this agent's processes were left on is ready again (#495): the cleanup is tried again for an agent with
   * no process that is `stop_failed`, or whose journal still names processes. A failure leaves it as it is, reported
   * once already. A terminated agent is the sweep's.
   */
  recover(runnerId: string): Promise<void> {
    return this.run(async () => {
      if (this.terminated || this.proc || this.starting || this.stopsInProgress > 0) return;
      if (this.attempting) return;
      const runner = this.d.runners?.byId(runnerId);
      if (!runner) return;
      const row = await this.d.store.agentByIdSystem(this.agent.id);
      const j = row?.runtimeJournal;
      const journaled = Boolean(j?.proc || j?.descendants?.length);
      // The journal may have moved on since this agent was picked: another runner's processes aren't this one's to drop.
      if (journaled && j?.runnerId !== runnerId) return;
      // The row too: a failed removal of a moved agent's workload marks it without this runtime.
      const failed = this.stopFailed() || row?.errorKind === "stop_failed";
      if (!failed && !journaled) return;
      let done: CleanupResult | undefined;
      try {
        done = await this.cleanup([runner]);
      } catch (err) {
        this.d.log.error(
          { err, agent: this.agent.handle },
          `cleanup after the runner turned ready failed${err instanceof Error ? `: ${err.message}` : ""}`,
        );
        return;
      }
      this.journalProc = undefined;
      this.carriedPids = [];
      this.journalWork = { tasks: [], crons: [] };
      await this.d.store.setRuntimeJournal(this.agent.id, null);
      this.journalJson = "null";
      if (done) await this.append(null, { type: "cleanup", ...done });
      if (failed) {
        const reported = this.erroredForwarded;
        this.errored = false;
        this.lastError = undefined;
        this.errorKind = undefined;
        this.erroredForwarded = false;
        await this.d.store.clearErrored(this.agent.id);
        this.slots.release(this.agent.id);
        if (reported && !this.archived) await this.forwardRecovered();
      }
      if (!this.errored && !this.archived && this.hasDeliverable())
        await this.beginAttempt("crash_recovery", false);
      this.publishStatus();
    });
  }

  /** S7 §10.2: the in-memory activity time, persisted as its own statement; a failure is only logged. */
  private persistActivity() {
    this.activityRecorded = Math.max(this.activityRecorded ?? 0, this.lastActivityAt);
    const at = new Date(this.lastActivityAt);
    void this.d.store
      .setLastActivity(this.agent.id, at)
      .catch((err: unknown) =>
        this.d.log.error({ err, agent: this.agent.handle }, "recording the last activity failed"),
      );
  }

  /**
   * S7 §8 step 4's cleanup: the workload's `remove` on the runner it ran on (Docker: the container stopped, then
   * removed, once no other process of the workspace runs in it; Host: whatever the journal names reaped). On success
   * the journal is cleared. False when it failed: `stop_failed`, keeping the slot (S5 §9.6), logged; no `errored` fact
   * (forwarding is latched off). The sweep retries. `listedOn`: a workload the sweep listed is removed there too, even
   * when the agent's last process ran elsewhere.
   */
  private async terminationCleanup(
    o: { listedOn?: Runner[] } = {},
  ): Promise<false | { done: CleanupResult | undefined }> {
    const runners = [...new Set([...this.cleanupRunners(), ...(o.listedOn ?? [])])];
    let done: CleanupResult | undefined;
    try {
      this.assertCleanable(runners);
      const owner = await this.workloadRef();
      for (const r of runners)
        done = merged(done, await r.isolation.remove(owner, { agentId: this.agent.id }));
    } catch (err) {
      this.d.log.error(
        { err, agent: this.agent.handle, runners: runners.map((r) => r.name) },
        `cleaning up a terminated agent failed${err instanceof Error ? `: ${err.message}` : ""}`,
      );
      await this.setErrored(stopFailedMessage(undefined), "stop_failed");
      return false;
    }
    this.journalProc = undefined;
    this.carriedPids = [];
    this.journalWork = { tasks: [], crons: [] };
    await this.d.store.setRuntimeJournal(this.agent.id, null);
    this.journalJson = "null";
    // Its home is gone from these runners: a terminated agent holds none of them (runners spec §8.1).
    await this.d.store.clearWorkloadRunner(
      this.agent.id,
      runners.map((r) => r.id),
    );
    // An earlier failed stop is resolved now: nothing of the agent is left. `stop_failed` would keep it a stuck
    // candidate (§8 step 5) and its workspace undeletable forever.
    if (this.stopFailed()) {
      this.errored = false;
      this.lastError = undefined;
      this.errorKind = undefined;
      await this.d.store.clearErrored(this.agent.id);
    }
    if (done) await this.append(null, { type: "cleanup", ...done });
    return { done };
  }

  /**
   * Synchronous: the archive route calls it before it stops the process, so no new send gets in. `by` is who archived
   * it (a mention), for the hand-back that ends a takeover in `stop()` (viewport spec §5.6); `@brownie` when unnamed.
   */
  markArchived(by?: string, stop = archiveStopLimit()): void {
    this.archived = true;
    this.archivedBy = by;
    this.archiveStop = stop;
    this.archivedStop = undefined;
  }

  /**
   * A Chief of Staff's owner was disabled or enabled. Synchronous, so no wake is granted after it. Disabling does not
   * stop a process (`stop()` does); enabling wakes nothing: the queue is delivered on the next wake.
   */
  setOwnerDisabled(disabled: boolean): void {
    this.ownerDisabled = disabled;
  }

  /** The closing latch (spec §5.6). Synchronous: a start already inside prepareStart re-checks it before the launch. */
  setNoStart(): void {
    this.noStart = true;
    this.updateWarmTimer();
    this.clearOwedBound();
  }

  /**
   * The closing latch dropped this agent's queued wake (spec §5.6). An attempt waiting on it never started a process,
   * so it ends here (memory and DB) rather than read as cut short at the next boot (§5.7 step 4). Its durable cause
   * stays: a `boot_resume` keeps its pending server-restarted notice, a crash recovery its errored state.
   */
  wakeDropped(): Promise<void> {
    return this.run(async () => {
      if (this.attemptReason) await this.endAttemptIfNothingStarts(this.attemptReason);
      this.publishStatus();
    });
  }

  /** The Supervisor's grant job: start with the slot it handed over, or give it back when no longer eligible. */
  grant(granted: WakeReason): Promise<void> {
    return this.run(async () => {
      const reason = this.wakeReason(granted);
      if (this.proc) {
        // Never release here: the slot is held by the running process and its exit releases it.
        this.d.log.error(
          { agent: this.agent.handle, reason },
          "grant for an agent that is running",
        );
        return;
      }
      // The whole eligibility predicate again (spec §5.2): the grant was bookkeeping, this is the agent's own turn.
      if (
        this.noStart ||
        this.slots.closing() ||
        !this.acceptsWake(reason) ||
        !this.hasDeliverable() ||
        this.held()
      ) {
        this.slots.release(this.agent.id);
        await this.endAttemptIfNothingStarts(reason);
        this.publishStatus();
        return;
      }
      await this.startAndFlush(reason, "granted start failed");
      await this.endAttemptIfNothingStarts(reason);
      this.publishStatus();
    });
  }

  /**
   * Boot's wake (spec §5.7 steps 5–6), never inline: `boot`, or `boot_resume` for interrupted work (a server-restarted
   * notice is pending), which is its single automatic attempt, persisted as it is woken (§9.2).
   */
  bootWake(reason: "boot" | "boot_resume"): Promise<void> {
    return this.run(async () => {
      if (this.terminated) return;
      if (reason === "boot_resume") await this.beginAttempt(reason, false);
      else await this.wakeFromJob(reason);
      this.publishStatus();
    });
  }

  /** Begins a hibernate in a job (spec §6.4). Resolves false when refused. Never waits for the exit. */
  hibernate(reason: HibernateReason): Promise<boolean> {
    return this.run(async () => {
      const ok = this.beginHibernate(reason);
      this.publishStatus();
      return ok;
    });
  }

  /**
   * The Supervisor's drop rules that only the runtime knows (spec §5.2, §9.2, §9.3, §9.6): never archived or
   * latched; while attempting, only the attempt's own wake; `stop_failed` only for Restart; `resume_unrecoverable`
   * only for Start a new session; any other errored agent only for crash recovery, Restart, reset or a human's message.
   */
  acceptsWake(reason: WakeReason): boolean {
    if (this.terminated || this.archived || this.noStart || this.ownerDisabled) return false;
    if (this.attempting) return reason === this.attemptReason;
    // A restored ex-main's resume is its own attempt (begun by `restored`): it starts an errored session too.
    if (reason === "ex_main_restore") return true;
    if (!this.errored) return true;
    // A failed fork (Q90) is never retried by itself: only a Restart, which forks again, starts it.
    if (this.errorKind === "stop_failed" || this.errorKind === "fork_failed")
      return reason === "restart";
    if (this.errorKind === "resume_unrecoverable") return reason === "reset";
    return ERRORED_WAKES.has(reason);
  }

  /**
   * The reason a queued or granted wake starts this agent with. While attempting it is the attempt's own: a queue
   * entry or grant from an older request (the Supervisor keeps one per agent, with its first reason) becomes the
   * attempt's start, so Restart or Start a new session is never dropped for an entry it found.
   */
  wakeReason(requested: WakeReason): WakeReason {
    return this.attempting && this.attemptReason ? this.attemptReason : requested;
  }

  /**
   * A wake is only granted with something to write (spec §5.2): a pending message, notice, waking fact, or a queued
   * compact. Passive items alone are not.
   */
  hasDeliverable(): boolean {
    return this.queue.some((e) => !isPassive(e));
  }

  /**
   * A turn is open or about to be: an open turn, a written batch awaiting its turn (`openTurnId` stays unset until
   * `turn_started`), an urgent hold, a compact in flight, or a stop under way.
   */
  private turnOpen(): boolean {
    return Boolean(
      this.openTurnId ||
        this.awaiting.length ||
        this.inFlight.length ||
        this.hold ||
        this.compactInFlight ||
        this.rawInFlight ||
        this.stopping,
    );
  }

  /**
   * S7 §8 step 5: a termination still stopping (a stop under way, a start, or a process whose stop hasn't failed) is
   * never stuck.
   */
  terminationSettling(): boolean {
    const proc = this.proc;
    return (
      this.stopsInProgress > 0 ||
      this.starting ||
      (Boolean(proc) && proc !== this.deadProc && !this.stopFailed())
    );
  }

  /** S7 §8 step 5: the sweep's last list showed a container still left for this terminated agent. */
  containerLeftListed(): boolean {
    return this.containerListed;
  }

  /** The stop failed even after escalation (spec §9.6): the process may still run and keeps the slot. */
  private stopFailed(): boolean {
    return this.errored && this.errorKind === "stop_failed";
  }

  /** A job that changes nothing, so its end re-evaluates the warm timer (a credential pause changed, spec §6.3). */
  recheck(): void {
    void this.run(async () => this.publishStatus());
  }

  /**
   * The reset of an owed agent (spec §7.3), while its credential is still paused: `rate_limit_reset`, then the
   * continue notice at the head of the queue, then the flag clears. Starts nothing (the Supervisor wakes after).
   */
  rateLimitReset(
    n: { credential: string; at?: Date },
    /** Re-checked inside the job: false when a later window replaced the one being reset (the flag stays). */
    current: () => boolean = () => true,
  ): Promise<void> {
    return this.run(async () => {
      if (!current() || this.terminated) return; // no continue notice for a terminated agent (S7 §12)
      if (!this.agent.rateLimitNoticeOwed) return; // already sent (a replace and the timed reset can coincide)
      await this.append(null, { type: "rate_limit_reset", credential: n.credential });
      await this.addNotice("rate_limit_reset", notices.rateLimitReset(n));
      await this.d.store.setNoticeOwed(this.agent.id, false);
      this.agent = { ...this.agent, rateLimitNoticeOwed: false };
      this.publishStatus();
    });
  }

  /** The credential's pause ended (spec §7.2): a running agent flushes what was held, a hibernated one asks for a wake. */
  resumeAfterReset(): void {
    void this.run(async () => {
      if (this.proc) await this.flushOrStop("flush after the reset failed");
      else if (this.hasDeliverable()) await this.wakeFromJob("rate_limit_reset");
      this.publishStatus();
    });
  }

  /**
   * The Supervisor's pull of this agent's image failed (spec §11.2): its wake was dropped, so the start fails here,
   * with the registry's error verbatim. An attempt waiting on that wake ends with it.
   */
  imagePullFailed(message: string, fix?: StartFix): Promise<void> {
    return this.run(async () => {
      if (this.proc || this.starting || this.terminated) return; // started meanwhile, or terminated: nothing failed
      await this.append(null, { type: "error", source: "spawn", message, ...(fix ? { fix } : {}) });
      await this.setErrored(message, "start");
      this.publishStatus();
    });
  }

  /** The fields that only the runtime knows. */
  live(): {
    status: AgentStatus;
    turnOpen: boolean;
    lastError?: string;
    errorKind?: ErrorKind;
    restartPending: boolean;
    restartWaitingOn: number;
    /** I2 §7.3: what the pending restart applies, sorted; empty when none is pending. */
    restartChanges: string[];
    /** The open background work: tasks (not ambient, and not awaited while the turn is open) and crons. */
    background: Background;
    /** S9 §10.2: the live in-session crons, the zone their text is written in, and a pending Stop crons. */
    crons: LiveCronView[];
    cronZone: string;
    stopCronsPending: boolean;
    rateLimitedUntil?: string;
    rateLimitExact?: boolean;
    runnerOff?: string;
    pendingMove: { to: string; from: string | null } | null;
    image?: { running: string | null; next: string };
    pulling?: boolean;
    turnStartedAt?: string;
    compacting?: boolean;
    takeover?: TakeoverLive;
    browser?: { state: Exclude<BrowserState, "off"> } | null;
    dockerInside: DockerInsideState | null;
    handoff?: HandoffLive;
  } {
    const pause = this.slots.pauseOf(this.agent.id);
    const t = this.takeover;
    return {
      status: this.status(),
      ...(t
        ? {
            takeover: {
              by: t.by,
              name: t.name,
              since: t.since.toISOString(),
              phase: t.phase,
              ...(t.pausingFor ? { pausingFor: t.pausingFor } : {}),
            },
          }
        : {}),
      ...this.browserLive(),
      dockerInside: this.dockerInsideLive(),
      ...(this.openHandoff
        ? {
            handoff: {
              reason: this.openHandoff.reason,
              to: this.openHandoff.to,
              at: this.openHandoff.at,
            },
          }
        : {}),
      turnOpen: Boolean(this.openTurnId),
      ...(this.openTurnId && this.turnStartedAt ? { turnStartedAt: this.turnStartedAt } : {}),
      compacting: this.compactInFlight,
      ...(pause
        ? { rateLimitedUntil: pause.until.toISOString(), rateLimitExact: pause.exact }
        : {}),
      ...(this.lastError && this.errored ? { lastError: this.lastError } : {}),
      ...(this.errorKind && this.errored ? { errorKind: this.errorKind } : {}),
      ...runnerDisabled(this.d.runners, this.d.runner),
      pendingMove: this.pendingMove ?? null,
      ...(this.capabilities()?.image && (this.nextImage ?? this.runningImage)
        ? {
            image: {
              running: this.runningImage ?? null,
              next: (this.nextImage ?? this.runningImage) as string,
            },
          }
        : {}),
      ...(this.slots.isPulling(this.agent.id) ? { pulling: true } : {}),
      restartPending: this.restartPending,
      restartWaitingOn: this.restartPending ? this.nonAmbient() : 0,
      restartChanges: this.restartPending
        ? [...new Set([...this.pendingChanges, ...this.configChanges])].sort()
        : [],
      background: this.background(),
      crons: this.cronsList(),
      cronZone: cronZoneOf(this.capabilities()?.clock),
      stopCronsPending: Boolean(this.stopCronsPending),
    };
  }

  /**
   * The live crons as the status lists them (S9 §10.2): `nextFireAt` only for one-shots (a recurring cron's is the first
   * firing, never updated), `expiresAt` only for recurring ones (Claude drops them after 7 days).
   */
  cronsList(): LiveCronView[] {
    return [...this.crons].map(([cronId, c]) => ({
      cronId,
      humanSchedule: c.humanSchedule,
      recurring: c.recurring,
      durable: c.durable,
      ...(c.recurring
        ? { expiresAt: new Date(c.createdAt + CRON_EXPIRY_MS).toISOString() }
        : { nextFireAt: new Date(c.nextFireAt).toISOString() }),
    }));
  }

  /** The background work shown on the agent: its live tasks (oldest first) and the live cron count. */
  background(): Background {
    return {
      tasks: this.bg.view((callId) => this.liveState.progressOf(callId), Boolean(this.openTurnId)),
      crons: this.crons.size,
    };
  }

  /** A subagent's progress line arrived: publish its status at most once per PROGRESS_INTERVAL_MS (a trailing edge). */
  private onSubagentProgress(callId: string) {
    if (!this.bg.isAgentCall(callId) || this.progressTimer) return;
    this.progressTimer = setTimeout(() => {
      this.progressTimer = undefined;
      // Through the job queue so it never publishes a mid-job snapshot; JSON dedup drops it when nothing changed.
      void this.run(async () => this.publishStatus()).catch((err: unknown) =>
        this.d.log.error({ err, agent: this.agent.handle }, "publishing progress failed"),
      );
    }, PROGRESS_INTERVAL_MS);
    this.progressTimer.unref?.();
  }

  private clearProgressTimer() {
    if (this.progressTimer) clearTimeout(this.progressTimer);
    this.progressTimer = undefined;
  }

  /** Spec §6.1: a stop now would lose work. */
  busy(): boolean {
    return (
      this.starting ||
      (Boolean(this.proc) && !this.sessionStarted) ||
      Boolean(this.openTurnId) ||
      this.inFlight.length > 0 ||
      this.awaiting.length > 0 ||
      this.compactInFlight ||
      this.rawInFlight ||
      Boolean(this.hold) ||
      this.nonAmbient() > 0 ||
      this.owedNotifications > 0 ||
      this.takeover !== undefined || // viewport spec §5.1: neither hibernated nor evicted while a human drives
      this.openHandoff !== undefined // §6 (D17, D38): nor while a human is on the way
    );
  }

  /** Spec §6.2: a live in-session cron keeps the process (and its slot) until it is gone. */
  pinned(): boolean {
    return this.crons.size > 0;
  }

  /**
   * Spec §6.3: running and started, not busy or pinned, no restart or stop under way, not errored, and nothing
   * deliverable queued unless the credential is paused (queued deliveries wait for the reset wake).
   */
  hibernatable(): boolean {
    const proc = this.proc;
    return (
      Boolean(proc) &&
      this.sessionStarted &&
      proc !== this.deadProc &&
      proc !== this.failingProc &&
      !this.stopping &&
      !this.noStart &&
      !this.terminated &&
      !this.busy() &&
      !this.pinned() &&
      !this.restartPending &&
      !this.errored &&
      !this.attempting &&
      (!this.hasDeliverable() || this.credentialPaused())
    );
  }

  /**
   * What the status reads of the agent's runner: the capabilities of the runner the last process started on, else of the
   * runner of record. Undefined when neither is a live runner.
   */
  capabilities(): IsolationCapabilities | undefined {
    const runner =
      this.procRunner ??
      (this.d.runner === undefined ? undefined : this.d.runners?.get(this.d.runner));
    return runner?.isolation.capabilities;
  }

  /**
   * T-11 §6.7 and ruling §3: an ended agent has none. A start's state holds. With no start, the state follows the setting
   * and the host's Sysbox reading (`peek`, never a daemon call). A cold reading is null and starts one refresh; the
   * status is published again when it lands.
   */
  private dockerInsideLive(): DockerInsideState | null {
    if (this.terminated || this.archived) return null;
    // A start's state is kept only when it is one: a local start with the setting off has none (null), and reads as no start.
    if (this.dockerInsideState) return this.dockerInsideState;
    const capabilities = this.capabilities();
    if (this.dockerOn === undefined || !capabilities) return null;
    // An agent outside a sandboxed runner reaches its machine's own Docker: the setting adds nothing there.
    if (!capabilities.sandboxed) return this.dockerOn ? "ignored" : "off";
    if (!this.dockerOn) return "off";
    const reading = this.sysboxReading();
    return reading === undefined ? null : sysboxDockerInside(reading);
  }

  /**
   * The host's Sysbox reading as the port has it. A cold one starts the refresh that publishes it; so does an `unknown`
   * one older than a minute (the daemon may have been coming up). One refresh at a time, and one a minute at most while
   * it stays unknown.
   */
  private sysboxReading(): SysboxSupport | undefined {
    const port = this.d.sysbox;
    if (!port) return undefined;
    const reading = port.peek();
    const stale = reading === "unknown" && Date.now() - (port.peekedAt() ?? 0) >= SYSBOX_TTL_MS;
    if ((reading === undefined || stale) && !this.sysboxRefreshing) {
      this.sysboxRefreshing = true;
      port.refresh().then(
        () => {
          this.sysboxRefreshing = false;
          this.publishStatus();
        },
        (err: unknown) => {
          this.sysboxRefreshing = false;
          this.d.log.error(
            { err, agent: this.agent.handle },
            "reading Sysbox for Docker inside failed",
          );
        },
      );
    }
    return reading;
  }

  /**
   * Browser spec §4.1: `live.browser` is the manager's state, or null with the setting off and for an ended agent (the
   * Browser view closes on null). Absent without a browser port.
   */
  private browserLive(): {
    browser?: { state: Exclude<BrowserState, "off"> } | null;
    browserUntilRestart?: { state: Exclude<BrowserState, "off"> };
  } {
    const state = this.d.browser?.state?.(this.agent.id);
    const live = liveBrowser(state, {
      ended: this.terminated || this.archived,
      on: this.browserLastOn,
    });
    // #358: the setting turned off waits for the restart that removes the browser (spec §4.6). `browser` is null at once
    // (the setting off wins for the view and a takeover), but the browser still runs: Agent details says so until then.
    const offPending = this.restartPending && this.configChanges.includes(BROWSER_TURNED_OFF);
    if (!offPending || state === undefined || state === "off") return live;
    return { ...live, browserUntilRestart: { state } };
  }

  statusFrame(): AgentStatusFrame {
    const l = this.live();
    return { type: "agent_status", agent: this.agentRef, ...l };
  }

  queueItems(): QueueItem[] {
    return this.queue.map((e) => this.itemOf(e));
  }

  /**
   * Shutdown and archive (spec §5.6, §6.6): the one hibernate path, `beginHibernate("shutdown")` (or `"archived"`
   * after `markArchived`) in a job, taking over a hibernate already stopping; then waits until the exit is recorded,
   * escalating a stop that times out (§9.6). Call it from outside this agent's jobs (the shutdown hook, the archive
   * route). `opts` is the stop's timing when this call begins it (default 3 s grace, 10 s after SIGTERM).
   *
   * Not bounded on its own: the stop begins only once the job at the head of the agent's queue finishes (a hung DB
   * call, a Docker `exited` job's container stop, bounded at 15 s). At shutdown the 20 s force-exit is the backstop,
   * and the next boot reaps whatever was left (the journal of an unclean exit isn't cleared; Docker containers are
   * stopped, spec §5.7).
   */
  async stop(opts?: { graceMs?: number; termWaitMs?: number }) {
    await this.stopAndWait(() => (this.archived ? "archived" : "shutdown"), opts);
  }

  /**
   * After an archive's `stop()`, whether or not a process ran: the workload stops on its runner, its drive mount with it
   * (a clean exit on a Host runner leaves the mount). As a job, so no start slips in between; nothing to do once the
   * agent is restored. It waits what the archive's limit has left; a stop that fails or is slower is only logged: an
   * archived owner gets no new drive token either way.
   */
  stopArchivedWorkload(): Promise<void> {
    return this.run(async () => {
      if (!this.archived) return;
      const owner = await this.workloadRef();
      const failed = (err: unknown, runner?: string) =>
        this.d.log.error(
          { err, agent: this.agent.handle, runner },
          "stopping an archived agent's workload failed",
        );
      const runners = this.cleanupRunners();
      const stops = runners.map((r) =>
        r.isolation.stop(owner, this.agent.id).then(
          () => true,
          (err: unknown) => {
            failed(err, r.name);
            return false;
          },
        ),
      );
      const all = Promise.all(stops);
      this.archivedStop = all.then((ok) => runners.length > 0 && ok.every(Boolean));
      await this.withinArchiveLimit(all).catch(failed);
    });
  }

  /**
   * After an archive's `stop()` and `stopArchivedWorkload()`: whether nothing of its workspace can save to the drive any
   * more, neither a process nor the drive mount. It waits for a stop that outlasts the archive, however long that takes.
   * False when a stop failed, when something still runs, or when that isn't known.
   */
  async archivedAndStopped(): Promise<boolean> {
    if (!(await this.archivedStop)) return false;
    const owner = await this.workloadRef();
    for (const r of this.cleanupRunners())
      if ((await r.isolation.mountEnded?.(owner)) === false) return false;
    return this.hosts().live(owner.ownerId).size === 0;
  }

  /** `stop`, or a rejection once the archive's limit has passed; the time it took comes off the limit. */
  private async withinArchiveLimit<T>(stop: Promise<T>): Promise<T> {
    const limit = this.archiveStop;
    const from = Date.now();
    try {
      return await withTimeout(
        stop,
        limit.leftMs,
        `It didn't finish within the archive's ${ARCHIVED_STOP_MS / 1000} s.`,
      );
    } finally {
      limit.leftMs = Math.max(0, limit.leftMs - (Date.now() - from));
    }
  }

  /**
   * A spawner's move stops this spawned agent (runners spec §6.6): `stop()`'s path with the hibernate recorded as
   * `moved`, with the runner it moves to and its spawner's mention (`by`), so the exit is a deliberate stop (no crash,
   * no recovery, no wake of its own: the move wakes it once it is done, `wakeAfterMove`). Resolves true when a process
   * was running and its exit is recorded; false when none ran (the move stops what the runner still holds itself).
   */
  stopForMove(move: { runner: string; by: string }): Promise<boolean> {
    return this.stopAndWait(() => "moved", undefined, move);
  }

  /**
   * After its spawner's move, done or failed (runners spec §6.6), a spawned agent its move stopped wakes as after a
   * Restart, so its `turn_cut_off` nudge (and anything else queued) is delivered. Only with something to deliver.
   */
  wakeAfterMove(): Promise<void> {
    return this.run(async () => {
      await this.wakeAfterExit("queued_items");
      this.publishStatus();
    });
  }

  /**
   * `stop()` and `stopForMove()`: begins (or joins) the stop as a hibernate of `reasonOf()` and waits for its exit.
   * `move`: what a `moved` hibernate records (a move never replaces a shutdown's or an archive's).
   */
  private async stopAndWait(
    reasonOf: () => HibernateReason,
    opts?: { graceMs?: number; termWaitMs?: number },
    move?: { runner: string; by: string },
  ): Promise<boolean> {
    // Synchronously, before any await: nothing launches from here on (refuseWhileStopping), even a start already
    // inside prepareStart, and an apply-restart waiting for its moment is dropped.
    this.stopsInProgress += 1;
    this.restartPending = false;
    this.pendingWake = false;
    this.publishStatus();
    try {
      const proc = await this.run(async () => {
        this.restartPending = false;
        this.pendingWake = false;
        // Viewport spec §5.6: an archive ends a takeover first; a shutdown leaves it for boot to close (§5.7).
        if (this.archived) await this.endTakeoverForEnd(this.archivedBy ?? "@brownie");
        // Task 15b: journaled before the stop, so a server killed before the exit is recorded still nudges.
        if (this.proc && this.openTurnId && !this.archived) await this.markTurnCut();
        // After the stop begins, so no write slips in between: `stopping` holds them from here.
        this.beginHibernate(reasonOf(), opts);
        if (move && this.afterExit?.kind === "hibernate" && this.afterExit.reason === "moved")
          Object.assign(this.afterExit, move);
        this.clearRestartNow();
        this.publishStatus();
        // The stop under way is the one to wait for: this one, or a Restart's or a failed start's (each with its own
        // intent, none of which wakes now). A stop_failed process gets one more escalation try (§9.6).
        return this.proc;
      });
      // stop() is idempotent per process: this joins the stop already under way.
      if (proc && (await proc.stop()).timedOut) await this.escalate(proc); // spec §9.6
      await this.settled();
      return Boolean(proc);
    } finally {
      this.stopsInProgress -= 1;
    }
  }

  /** All queued jobs, including events already emitted by the process, have run. */
  async settled() {
    for (;;) {
      const before = this.submitted;
      await new Promise((r) => setImmediate(r));
      await this.jobs.idle();
      await new Promise((r) => setImmediate(r));
      if (this.submitted === before) return;
    }
  }

  /** Every job goes through here, so `settled()` can tell when no new job was submitted. */
  private run<T>(job: () => Promise<T>): Promise<T> {
    this.submitted += 1;
    return this.jobs.run(async () => {
      const began = new Date();
      try {
        return await job();
      } finally {
        await this.updateTakeover(); // and whether a pausing takeover is quiet now (viewport spec §5.2)
        this.updateWarmTimer(); // every input change re-evaluates the warm timer (spec §6.3)
        this.updateLoop(began);
        this.updateSnapshotTimer();
      }
    });
  }

  /**
   * Starts and drops the end-of-loop window after each job. `began`: when the job that made the agent working started,
   * so a message that job delivered is inside the loop. The normal end is decided earlier, inside the job of the last
   * event (`endLoopBeforeIdle`), so no idle is published between a loop and its reminder; an end reached by any other
   * job falls back to a job of its own.
   */
  private updateLoop(began: Date) {
    const status = this.status();
    if (!this.loop) {
      if (status === "working" && !this.loopEnding) {
        this.loop = {
          startedAt: began,
          didWork: false,
          byHint: this.nextLoopByHint,
          endedBadly: false,
          turns: 0,
          byOwnCron: false,
        };
        this.nextLoopByHint = false;
      }
      return;
    }
    if (status === "idle") {
      const loop = this.loop;
      this.loop = undefined;
      // No hint is possible: drop the loop at once (no loopEnding, no job: no working/idle flicker).
      if (loop.byHint) this.settleReminderChat();
      if (loop.byHint || loop.endedBadly || this.archived || this.terminated) return;
      this.loopEnding = true; // set before the job is queued: no idle shows meanwhile
      void this.run(async () => {
        await this.endLoop(loop);
        this.publishStatus();
      }).catch((err: unknown) =>
        this.d.log.error({ err, agent: this.agent.handle }, "the end-of-loop hint failed"),
      );
    } else if (
      status === "hibernated" ||
      status === "errored" ||
      status === "terminated" ||
      status === "rate_limited" ||
      status === "paused"
    )
      this.loop = undefined;
  }

  /**
   * Inside the job of an event, before its status frame: when this event leaves the agent idle, the loop ends here and
   * its reminder (if due) is queued and delivered in the same job, so the agent is never published idle in between.
   */
  private async endLoopBeforeIdle() {
    const loop = this.loop;
    if (!loop || this.status() !== "idle") return;
    this.loop = undefined;
    await this.endLoop(loop);
  }

  /**
   * The end of a loop: the reminder decision and its delivery. Best-effort (a failure is logged, never fails the job or
   * the agent). `loopEnding` keeps the status working until it is done, whatever the outcome.
   */
  private async endLoop(loop: NonNullable<AgentRuntime["loop"]>) {
    this.loopEnding = true;
    if (loop.byHint) this.settleReminderChat(); // the reminder loop is over: its outcome is readable
    try {
      await this.maybeHint(loop);
    } catch (err) {
      // After a notice was queued the hint stays: the queued reminder still wakes a hint loop.
      if (!this.queue.some(isReminder)) this.nextLoopByHint = false;
      this.d.log.error({ err, agent: this.agent.handle }, "the end-of-loop hint failed");
    } finally {
      this.loopEnding = false;
      // The reminder was dropped or never delivered (nothing queued, nothing starting): the next loop is a normal one.
      if (this.nextLoopByHint && this.status() === "idle") {
        this.nextLoopByHint = false;
        this.settleReminderChat();
      }
    }
  }

  /** The owed humans' Chat changed (the reminder loop ended, or its reminder was dropped); forgets them. */
  private settleReminderChat() {
    const owed = this.reminderOwed;
    this.reminderOwed = [];
    this.chatChanged(owed);
  }

  /** A reminder discarded from the queue (a session reset, a notice whose row is gone) no longer wakes a hint loop. */
  private forgetDroppedReminder() {
    if (
      this.nextLoopByHint &&
      !this.queue.some(isReminder) &&
      !this.inFlight.some((b) => b.some(isReminder))
    ) {
      this.nextLoopByHint = false;
      this.settleReminderChat();
    }
  }

  private statusWithoutLoopEnding(): AgentStatus {
    const was = this.loopEnding;
    this.loopEnding = false;
    try {
      return this.status();
    } finally {
      this.loopEnding = was;
    }
  }

  /** A stop, hibernate, restart or archive is pending or under way: no reminder is enqueued, the stop wins. */
  private reminderBlocked() {
    return (
      this.stopping ||
      this.noStart ||
      this.stopsInProgress > 0 ||
      this.restartPending ||
      Boolean(this.restartNowPending) ||
      this.slots.closing() ||
      this.archived ||
      this.terminated
    );
  }

  /** The end-of-loop reminder: the agent did work and told no one, or owes someone an answer. Never twice in a row. */
  private async maybeHint(loop: NonNullable<AgentRuntime["loop"]>) {
    if (loop.byHint || loop.endedBadly || this.archived || this.terminated) return;
    if (this.reminderBlocked()) return;
    // A new loop started in the gap (the fallback path): it is not the one that ended, so no hint.
    if (this.statusWithoutLoopEnding() !== "idle") return;
    const { told, owed } = await this.d.store.loopOutcome(this.agent.id, loop.startedAt);
    // Silent work is reminded, except in a loop the agent's own cron started; Brownie schedules (@scheduler) keep it.
    const untold = loop.didWork && !told && !loop.byOwnCron;
    if (!untold && !owed.length) return;
    const mentions = await Promise.all(owed.map((id) => this.d.store.principalMention(id)));
    const text = notices.reminderText({ untold, owed: mentions });
    if (!text || this.reminderBlocked()) return; // re-checked after the awaits: a stop that arrived meanwhile wins
    await this.addNotice("reminder", text);
    // Right after it is queued, before any flush or wake that may throw (the queued reminder stays and wakes a hint
    // loop): tell the owed humans now, and again when the reminder's loop ends or it is dropped.
    this.nextLoopByHint = true; // `endLoop` clears it if nothing is pending
    this.reminderOwed = owed;
    this.chatChanged(owed);
    if (this.proc) await this.flush();
    else await this.wakeToDeliver("reminder", { attempts: false, inline: false });
  }

  /**
   * An API job. An unexpected failure (a DB write after a stdin write, say) gets the same treatment as one in
   * an event job (spec §11): stop the process and mark errored, then reject the API call.
   */
  private apiJob<T>(job: () => Promise<T>): Promise<T> {
    return this.run(async () => {
      try {
        return await job();
      } catch (err) {
        if (
          !(
            err instanceof AgentStartError ||
            err instanceof AgentArchivedError ||
            err instanceof AgentTerminatedError ||
            err instanceof NoOpenTurnError ||
            err instanceof CompactingError ||
            err instanceof CommandsUnsupportedError ||
            err instanceof SelfCommandPendingError ||
            err instanceof RecoveryRefusedError ||
            err instanceof NotSenderError ||
            err instanceof AlreadyDeliveredError ||
            err instanceof AgentEndedError ||
            err instanceof TakeoverRefusedError ||
            err instanceof StopCronsError
          ) &&
          this.proc
        )
          await this.onJobFailure(this.proc, err);
        throw err;
      }
    });
  }

  // ---------- internals ----------

  private status(): AgentStatus {
    const turnOpen = Boolean(this.openTurnId);
    return statusOf({
      terminated: this.terminated && this.terminationCommitted, // a provisional latch doesn't show (S7 §8 step 1)
      errored: this.errored,
      attempting: this.attempting,
      working:
        this.starting ||
        (Boolean(this.proc) && !this.sessionStarted) ||
        Boolean(this.openTurnId) ||
        this.awaiting.length > 0 ||
        this.compactInFlight ||
        this.rawInFlight ||
        this.loopEnding,
      credentialPaused: this.credentialPaused(),
      takeover: this.takeover !== undefined,
      hasPendingWork: this.hasDeliverable(),
      queuedWake: this.slots.isQueued(this.agent.id),
      processRunning: Boolean(this.proc),
      agentTasks: this.bg.agentTasks(turnOpen),
      otherTasks: this.bg.otherTasks(turnOpen),
    });
  }

  private credentialPaused(): boolean {
    return this.slots.pauseOf(this.agent.id) !== undefined;
  }

  /** Viewport spec §5.1 (D10): the one hold on writes and launches, shared by the rate-limit pause and a takeover. */
  private held(): boolean {
    return this.credentialPaused() || this.takeover !== undefined;
  }

  private itemOf(e: Entry): QueueItem {
    return e.kind === "message"
      ? {
          id: e.row.id,
          kind: e.row.kind === "system" || isPeer(e) ? "notice" : "message",
          body: e.row.body,
          urgent: e.row.urgent,
          from: e.fromMention ?? e.from,
          fromKind: e.fromKind,
          createdAt: e.row.createdAt.toISOString(),
          ...taskFieldsOf(e.row),
          ...queueScheduleOf(e.row),
          ...(e.row.clientMessageId ? { clientMessageId: e.row.clientMessageId } : {}),
          // U3 §6.3: a Stop (or urgent send) is waiting for the interrupted turn's result.
          ...(this.takeover
            ? { waitReason: "paused" as const }
            : this.hold
              ? { waitReason: "stopping" as const }
              : {}),
        }
      : e.kind === "raw"
        ? {
            id: e.id,
            kind: "raw",
            body: e.text,
            from: e.by,
            fromKind: e.userId ? "human" : "agent",
            createdAt: e.createdAt.toISOString(),
            ...(e.clientMessageId ? { clientMessageId: e.clientMessageId } : {}),
            ...(this.takeover
              ? { waitReason: "paused" as const }
              : this.proc && this.turnOpen()
                ? { waitReason: "turn" as const }
                : {}),
          }
        : {
            id: e.id,
            kind: "compact",
            from: e.by,
            fromKind: e.userId ? "human" : "agent",
            createdAt: e.createdAt.toISOString(),
            ...(e.focus ? { focus: e.focus } : {}),
            ...(e.clientMessageId ? { clientMessageId: e.clientMessageId } : {}),
            ...(this.takeover ? { waitReason: "paused" as const } : {}),
          };
  }

  /** `afterPublish` runs in the same tick as the `session_event` publish (U3 §11.2: a live reset right after its row). */
  private async append(
    turnId: string | null | undefined,
    event: AnyEvent,
    tx?: Tx,
    afterPublish?: () => void,
  ) {
    const dto = await this.d.store.append(this.agent.id, turnId ?? null, event, tx);
    if (!tx) {
      this.retireLive(event);
      this.d.bus.publish(this.agent.id, {
        type: "session_event",
        agent: this.agentRef,
        event: dto,
      });
      this.endSubagentLive(event, dto.seq);
      afterPublish?.();
    }
    await this.forwardEvent(event, dto.seq);
    return dto;
  }

  /**
   * S6 §9.1, by event type, once the event is stored: API errors and refusals as `turn_failed`, denials as `denied`.
   * The report's text is never forwarded; it stays in its session.
   */
  private async forwardEvent(e: AnyEvent, seq: number) {
    if (this.terminated) return; // S7 §8: nothing about a terminated agent is forwarded
    if (e.type === "error" && (e.source === "api" || e.source === "refusal"))
      await this.forwardFact("turn_failed", { text: e.message }, seq);
    else if (e.type === "permission_denied")
      await this.forwardFact("denied", { tool: e.toolName, text: e.reason }, seq);
  }

  private async forwardFact(fact: FactCode, detail?: FactDetail, subjectSeq?: number) {
    if (this.terminated) return; // S7 §8: the peer event (or the spawner's tool result) already said it
    await this.d.forward({
      agentId: this.agent.id,
      fact,
      body: factFor(fact, await this.d.store.principalMention(this.agent.id), detail),
      ...(subjectSeq !== undefined ? { subjectSeq } : {}),
    });
  }

  /** Errored with no attempt pending (S6 §9.1): forwarded once per errored episode. */
  private async forwardErrored() {
    if (this.erroredForwarded || this.terminated) return;
    // Set before the write so a re-entrant failure path (onJobFailure → setErrored) doesn't report it again; a failed
    // insert reported nothing, so the flag is cleared and a later errored path can retry.
    this.erroredForwarded = true;
    try {
      await this.forwardFact("errored", this.lastError ? { text: this.lastError } : {});
    } catch (err) {
      this.erroredForwarded = false;
      throw err;
    }
  }

  /** The error cleared (an attempt succeeded, or Start a new session): the episode ends. */
  private async forwardRecovered() {
    if (this.terminated) return;
    this.erroredForwarded = false;
    await this.forwardFact("recovered");
  }

  /** Publishes the status frame when it changed. The Supervisor calls it when the agent's queue entry changes. */
  publishStatus() {
    const frame = this.statusFrame();
    const json = JSON.stringify(frame);
    const ended = this.bg.takeEnded(); // a finished task's outcome goes out once, on the first frame after it
    if (json === this.lastStatusJson && ended.length === 0) return;
    this.lastStatusJson = json;
    const out = { ...frame, ...(ended.length ? { ended } : {}) };
    // A Chief of Staff's frames go to its owner only (vis §7).
    if (this.agent.chiefOfStaff) this.d.bus.publishToUser(this.agent.reportsTo, out);
    else this.d.bus.publishAll(out);
  }

  private publishQueue() {
    this.d.bus.publish(this.agent.id, {
      type: "queue",
      agent: this.agentRef,
      items: this.queueItems(),
    });
  }

  /**
   * Errored with its reason (spec §8.3), in memory first so a failing DB write keeps the truth. Any error ends an
   * attempt in progress: this is the attempt's failure (spec §9.2).
   */
  private async setErrored(message: string, kind: ErrorKind) {
    this.errored = true;
    this.lastError = message;
    this.errorKind = kind;
    this.attempting = false;
    this.attemptReason = undefined;
    this.authRestarted = false; // each episode gets its own single restart
    await this.d.store.setErrored(this.agent.id, message, kind);
    // Every caller (start, resume, resume_unrecoverable, stop_failed, internal) leaves no attempt pending (S6 §9.1).
    await this.forwardErrored();
  }

  /** Spec §9.2: a human's message to an errored agent makes one attempt, unless recovery needs another action. */
  private messageStartsAttempt(): boolean {
    return !this.proc && this.messageMayAttempt();
  }

  private messageMayAttempt(): boolean {
    return (
      this.errored &&
      !this.attempting &&
      this.errorKind !== "resume_unrecoverable" &&
      this.errorKind !== "stop_failed" &&
      this.errorKind !== "fork_failed"
    );
  }

  /**
   * Spec §9.2: begin an attempt (persisted, so boot can tell one cut short) and request its wake. `inline` for an API
   * job (an immediate start failure rejects the call). A dropped wake ends the attempt at once: nothing will start.
   */
  private async beginAttempt(reason: WakeReason, inline: boolean) {
    await this.markAttempting(reason);
    try {
      if (inline) await this.wakeInline(reason);
      else await this.wakeFromJob(reason);
    } finally {
      await this.endAttemptIfNothingStarts(reason);
    }
  }

  /** The attempt's flag (memory and DB) without its wake: a stop's exit requests it (Restart of a process left). */
  private async markAttempting(reason: WakeReason) {
    this.attempting = true;
    this.attemptReason = reason;
    this.attemptBatchWritten = false;
    this.attemptOwedAtExit = undefined;
    await this.d.store.setAttempting(this.agent.id, true);
    this.publishStatus();
  }

  /**
   * Viewport spec §5.6: no Restart or Start a new session while a human has the agent's browser: a restart would stop
   * the process (and may reap the browser daemon) under the driver, who can hand back first.
   */
  private refuseWhileTakenOver() {
    if (this.takeover)
      throw new RecoveryRefusedError(
        "taken_over",
        `${this.takeover.name} has @${this.agent.handle}'s browser; hand back first.`,
      );
  }

  /** Spec §9.2: no Restart or Start a new session in the middle of an attempt. */
  private refuseRecoveryWhileAttempting() {
    if (this.attempting)
      throw new RecoveryRefusedError(
        "attempt_in_progress",
        `@${this.agent.handle} is already being recovered. Wait for that attempt to finish.`,
      );
  }

  /**
   * Restart of a `stop_failed` agent (spec §9.6): one more escalation try. With the process left: SIGKILL or the
   * container stop again, and the exit (intent restart) releases the slot and wakes; a failure is `stop_failed`
   * again (intent internal, no wake). With no process (a crash's cleanup failed): the cleanup again, then the held
   * slot is released and the restart's wake follows as usual.
   */
  private async retryStopFailed(by: string) {
    await this.markAttempting("restart");
    const proc = this.proc;
    if (proc) {
      this.stopping = true;
      this.afterExit = { kind: "restart", by };
      await this.escalateNow(proc, { removeOnFailure: true });
      return;
    }
    let done: CleanupResult | undefined;
    try {
      done = await this.cleanup();
    } catch (err) {
      this.d.log.error({ err, agent: this.agent.handle }, "cleanup on restart failed");
      // The last resort (spec §9.6): the stop failed again, so the workload is force-removed (Docker: the container).
      done = (await this.forceRemoveWorkload()) ? { container: "removed" } : undefined;
      if (!done) {
        await this.setErrored(stopFailedMessage(undefined), "stop_failed");
        return;
      }
    }
    this.journalProc = undefined;
    this.carriedPids = [];
    await this.persistJournal();
    if (done) await this.append(null, { type: "cleanup", ...done });
    this.slots.release(this.agent.id);
    await this.wakeFromJob("restart");
    await this.endAttemptIfNothingStarts("restart");
  }

  /**
   * Every refusal of an attempt's start clears it (memory and DB): a dropped wake, a start refused without an error
   * (a stop in progress, the closing latch, archived) or a grant found ineligible. Not while a process exists, a start
   * is under way, or the wake still waits for a slot (queued, granted, or requeued for a pause).
   */
  private async endAttemptIfNothingStarts(reason: WakeReason) {
    if (!this.attempting || this.attemptReason !== reason) return;
    if (this.proc || this.starting || this.slots.isQueued(this.agent.id)) return;
    this.attempting = false;
    this.attemptReason = undefined;
    await this.d.store.setAttempting(this.agent.id, false);
    this.publishStatus();
    // S6 §9.1: an errored agent whose attempt never started is errored with no attempt pending (a crash's recovery
    // dropped or refused). Inside an episode already reported (a human retry) this is a no-op.
    if (this.errored) await this.forwardErrored();
  }

  /** Spec §9.2: the attempt's batch turn ended with the process running. Clears the attempt and the error. */
  private async attemptSucceeded() {
    const wasErrored = this.errored; // a boot_resume attempt may run on an agent that never errored
    this.attempting = false;
    this.attemptReason = undefined;
    this.errored = false;
    this.lastError = undefined;
    this.errorKind = undefined;
    await this.d.store.clearErrored(this.agent.id);
    if (wasErrored) await this.forwardRecovered();
  }

  /** The runtime's own drop rules first (any slot port), then the slot port's. */
  private requestWake(reason: WakeReason, inline: boolean): "granted" | "queued" | "dropped" {
    if (!this.acceptsWake(reason)) return "dropped";
    return this.slots.requestWake(this.agent.id, reason, inline);
  }

  /**
   * Spec §7.5: the next start of this agent (a new session, no session yet) forks from `from` instead of starting fresh.
   * Call before the wake that delivers the brief; a stored session id always wins over it.
   */
  forkOnStart(from: ForkFrom): void {
    this.pendingFork = from;
    this.forkWasCarried = false;
  }

  /**
   * B2 §7.5: a session whose fork couldn't be taken (no anchor in the source's session file). A start failure like any
   * other (D26): the reason is stored and shown, and its parent gets the `errored` fact.
   */
  forkFailed(message: string): Promise<void> {
    return this.run(async () => {
      if (this.proc || this.starting || this.terminated) return;
      await this.failFork(message);
    });
  }

  /**
   * Spec §7.5 step 5 (D49), once, at a fork's first turn end: one read of the session's own harness session file. Anything of
   * another harness session after the anchor errors the session (`fork_failed`) and stops its process. A file the check can't
   * read, or one without the anchor, is logged and let through (Task 6 checks the live shape).
   */
  private async forkCarried(proc: HarnessProcess): Promise<boolean> {
    const check = this.forkCheck;
    this.forkCheck = undefined;
    if (!check || !this.d.forkGuard || this.procHarness === undefined) return false;
    let found: ForkCheck;
    try {
      const row = await this.d.store.agentByIdSystem(this.agent.id);
      if (!row?.sessionId) return false;
      found = await this.d.forkGuard({
        agent: this.agent,
        harness: this.procHarness,
        sessionId: row.sessionId,
        anchor: check.anchor,
        ...(check.sourceId ? { sourceId: check.sourceId } : {}),
      });
    } catch (err) {
      this.d.log.error({ err, agent: this.agent.handle }, "checking a session's fork failed");
      return false;
    }
    if (found === "unverifiable")
      this.d.log.warn({ agent: this.agent.handle }, "a session's fork couldn't be checked");
    if (found !== "foreign") return false;
    await this.failFork(FORK_CARRIED);
    this.stopFailing(proc);
    return true;
  }

  /**
   * The `error` event and errored `fork_failed` (Q90): nothing retries it but a Restart, which forks again. The session's
   * session is dropped (D62: a §7.5 failure's session carried the parent's turn), so it has no session and no fork:
   * the one state a Restart forks again from.
   */
  private async failFork(failure: string) {
    if (failure === FORK_CARRIED) this.forkWasCarried = true;
    // The kept snapshot carried the parent's turn: the reason the Restart reads to cut again stays.
    const message = failure === FORK_LOST && this.forkWasCarried ? FORK_CARRIED : failure;
    this.pendingFork = undefined;
    this.forkCheck = undefined;
    await this.d.store.setSessionId(this.agent.id, null);
    await this.append(null, { type: "error", source: "spawn", message });
    await this.setErrored(message, "fork_failed");
    this.publishStatus();
  }

  /**
   * Q90, D62: whether a Restart of this session must fork again first: only when it has no harness session id of its own
   * (`sessionId`, read fresh) and no fork to take, which is where a failed fork leaves it. A session with a harness session id of its own
   * resumes it; it never forks again. Never while a process, a start or an attempt is under way.
   */
  needsFork(sessionId: string | null): boolean {
    if (this.agent.kind !== "session" || this.proc || this.starting || this.attempting)
      return false;
    return !sessionId && !this.pendingFork;
  }

  /** Q90: a Restart's new fork, taken by the next start. Call before `restartNow`. */
  refork(from: ForkFrom): Promise<void> {
    return this.run(async () => {
      this.pendingFork = from;
      this.forkWasCarried = false;
    });
  }

  /** B2 §10 (Q79): when the open end-of-loop window began (the agent went working); undefined while it is idle. */
  loopStartedAt(): Date | undefined {
    return this.loop?.startedAt;
  }

  /**
   * Antigravity spec §5.1: a validated hook from `POST /api/harness-hooks`, folded into the running process's events.
   * With no process (gone, or never started) it is dropped: it never starts one.
   */
  hook(payload: HarnessHookPayload): void {
    this.proc?.hook?.(payload);
  }

  /** True while a process exists or a start is under way (prepare to spawn): host writes to the workdir must be staged. */
  hasProcess(): boolean {
    return Boolean(this.proc) || this.starting;
  }

  /**
   * Only called from API jobs (send, compact): asks for a slot and, when granted, starts inline so an immediate
   * start failure still rejects the call (S3's 503). A flush never restarts a dead process.
   */
  private async wakeInline(reason: WakeReason): Promise<boolean> {
    if (this.proc) return true;
    const r = this.requestWake(reason, true);
    if (r === "granted") await this.startNow(reason);
    return r !== "dropped";
  }

  /**
   * From inside a job that isn't an API call: request a wake and start at once when the port grants it. False when
   * the wake was dropped.
   */
  private async wakeFromJob(reason: WakeReason): Promise<boolean> {
    const r = this.requestWake(reason, false);
    if (r === "granted") await this.startAndFlush(reason, "wake failed");
    return r !== "dropped";
  }

  /** `startNow` and a flush, with failures handled here (no API call to reject). */
  private async startAndFlush(reason: WakeReason, what: string) {
    try {
      await this.startNow(reason);
      await this.flush();
    } catch (err) {
      // A start failure is already recorded (an `error` event, errored with its real message and fix).
      if (
        !(
          err instanceof AgentStartError ||
          err instanceof AgentArchivedError ||
          err instanceof AgentTerminatedError
        )
      ) {
        if (this.proc) await this.onJobFailure(this.proc, err);
        else this.d.log.error({ err, agent: this.agent.handle }, what);
      }
    }
  }

  /**
   * Internal primitive, call only inside this agent's own job, with a slot granted: prepare, launch,
   * `process_started`. Any throw before the launch gives the slot back.
   */
  private async startNow(reason: WakeReason) {
    let launched = false;
    let requeue = false;
    this.starting = true;
    this.keepSlotAfterFailedStart = false;
    try {
      requeue = !(await this.launch(reason, () => {
        launched = true;
      }));
    } finally {
      this.starting = false;
      // A container that couldn't be stopped keeps the slot (stop_failed, spec §9.6).
      if (!launched && !this.keepSlotAfterFailedStart) this.slots.release(this.agent.id);
    }
    // A pause that landed after the grant (spec §5.2): back to the queue (a granted entry keeps its place).
    if (requeue && !this.keepSlotAfterFailedStart) {
      this.requestWake(reason, false);
      this.publishStatus();
    }
  }

  /**
   * False when nothing launched and the wake goes back to the queue: the credential was paused meanwhile (no first line
   * could be written), or the image went missing (the wake is pulled again).
   */
  private async launch(reason: WakeReason, onLaunched: () => void): Promise<boolean> {
    this.refuseBeforeLaunch();
    if (this.d.moveOnStart)
      try {
        await this.d.moveOnStart(this.agent);
        this.pendingMove = undefined;
      } catch (err) {
        if (err instanceof MovePendingError) return this.waitForMove(err);
        this.pendingMove = undefined;
        return this.failStart(err, "moving the workload failed");
      }
    // One token per launch (spec §5.2), revoked when its process exits; a start that never gets a process revokes it
    // here, whatever the failure and whether or not the slot is kept. The plaintext goes only to prepareStart.
    const { token, generation } = this.d.tokens.mint(this.agent.id);
    let assigned = false;
    try {
      return await this.launchWith(reason, token, generation, () => {
        assigned = true;
        onLaunched();
      });
    } finally {
      if (!assigned) this.d.tokens.revoke(this.agent.id, generation);
    }
  }

  private async launchWith(
    reason: WakeReason,
    agentToken: string,
    generation: number,
    onLaunched: () => void,
  ): Promise<boolean> {
    // prepareStart takes the workspace owner's ref lock (KeyedMutex is not re-entrant). The runtime never holds that
    // lock: it has no handle to it, and its own serialization is the job queue.
    // Q90: a From-main session never starts a blank session. With no session of its own and no fork to take, it
    // refuses. An Empty session's first start is a fresh conversation (spec §4.1).
    if (this.agent.kind === "session" && this.agent.startedFrom === "main" && !this.pendingFork) {
      const own = await this.d.store.agentByIdSystem(this.agent.id);
      if (!own?.sessionId) {
        const kept = await this.d.keptFork?.(this.agent.id).catch(() => undefined);
        if (kept) {
          this.pendingFork = kept;
          this.forkWasCarried = false;
        } else {
          await this.failFork(FORK_LOST);
          throw new AgentStartError(FORK_LOST);
        }
      }
    }
    // I2 §7.3: stamped before the prepare reads the config, so a change landing during the prepare is held for the next
    // process (the start may have read the config before it).
    const procStartedAt = this.d.store.clock();
    let prepared: PreparedSpec;
    try {
      prepared = await this.d.prepareStart(this.agent, { agentToken });
    } catch (err) {
      if (err instanceof AgentArchivedError) this.archived = true;
      if (err instanceof AgentArchivedError) throw err;
      // Terminated during prepare: not a start failure to record (and nothing to forward).
      if (this.terminated) throw new AgentStartError(TERMINATED_START);
      return this.failStart(err, "prepareStart failed");
    }
    // `effective` holds env values: it is kept out of the spec the driver sees, and kept as `started` at the launch.
    const {
      runner,
      workload: workloadSpec,
      credentialId,
      credentialGeneration,
      accountEtag,
      effective,
      browserNotice,
      mcpNotice,
      ...prepSpec
    } = prepared;
    // prepareStart recorded the credential it resolved as the row's run state; the pause checks below and the
    // Supervisor's `credentialOf` read this copy.
    this.agent = { ...this.agent, startedCredentialId: credentialId };
    // I2 §6.2: the Supervisor checked (and pulled) `nextImage` before the grant. A start that resolved another image (a
    // disk edit no scan has seen yet) updates it and goes back through the pull, as an image found missing does.
    if (
      workloadSpec.image !== undefined &&
      (workloadSpec.image !== this.nextImage || runner.name !== this.nextImageRunner)
    ) {
      this.nextImage = workloadSpec.image;
      this.nextImageRunner = runner.name;
      this.leaveWorkspace(); // nothing was ensured: the workload is left as the start found it
      return false;
    }
    const spec: AgentRuntimeSpec = prepSpec;
    // Never two processes for one session (spec §12): what the journal still names is reaped first, on the runner it
    // ran on, before the workload is touched. A failure fails the start `stop_failed`.
    try {
      await this.reapBeforeStart(
        runner,
        (await this.d.store.agentByIdSystem(this.agent.id))?.runtimeJournal ?? null,
      );
    } catch (err) {
      this.leaveWorkspace(); // nothing was ensured: no process of it runs
      throw err;
    }
    // The workload (spec §10 step 4; Docker: the container), outside the workspace lock; any throw from here to the
    // launch stops it.
    let workload: Workload;
    try {
      workload = await this.ensureWorkload(runner, workloadSpec);
    } catch (err) {
      // A failed ensure already stopped (or left, for another process) the workload; an invariant's throw didn't.
      this.leaveWorkspace();
      throw err;
    }
    if (this.d.serverId) {
      try {
        await checkServerAddress(runner, workload, {
          serverId: await this.d.serverId(),
          url: spec.env.BROWNIE_URL ?? "",
        });
      } catch (err) {
        // The start fails with the check's own words, and the workload this start ensured is stopped (spec §5.2).
        try {
          throw await this.recordStartFailure(err, "the server-address check failed");
        } finally {
          await this.stopUnlaunchedWorkload(runner);
        }
      }
    }
    const container = workload.container
      ? { ...workload.container, image: workload.container.image ?? workloadSpec.image ?? "" }
      : undefined;
    let resumeSessionId: string | undefined;
    let fork: ForkPoint | undefined;
    let dockerNotified: string | null = null;
    try {
      const row = await this.d.store.agentByIdSystem(this.agent.id);
      resumeSessionId = row?.sessionId ?? undefined;
      fork = resumeSessionId ? undefined : forkPointOf(this.pendingFork);
      dockerNotified = row?.dockerInsideNotified ?? null;
      // Right before the launch: a stop(), archive or the closing latch that arrived during prepare must not be outrun.
      this.refuseBeforeLaunch();
    } catch (err) {
      await this.stopUnlaunchedWorkload(runner);
      throw err;
    }
    if (this.held()) {
      await this.stopUnlaunchedWorkload(runner);
      return false;
    }
    // Browser spec §6.1 (T19): a passive notice for a missing or mismatched agent-browser; it never fails the start.
    if (browserNotice)
      await this.addNotice(browserNotice.type, browserNotice.text).catch((err) =>
        this.d.log.error({ err, agent: this.agent.handle }, "queuing the browser notice failed"),
      );
    // Secret blast radius §5.5: the MCP servers this start left out, a passive notice; it never fails the start.
    if (mcpNotice)
      await this.addNotice(mcpNotice.type, mcpNotice.text).catch((err) =>
        this.d.log.error({ err, agent: this.agent.handle }, "queuing the MCP notice failed"),
      );
    // T-11 §6.7 (Q7): a fallback is told once, when its state first appears: the last one told is stored, so a server
    // restart doesn't tell it again. `addNotice` appends after the pending notices, so a pending access_approved
    // (written by the Approve that turned the setting on) stays ahead of it. A start that isn't a fallback drops a
    // pending one an earlier start queued but never launched: it is no longer true.
    const dockerState = startDockerInside(runner.isolation.capabilities.sandboxed, {
      localSettingOn: dockerSettingOn(effective.doc),
      mode: workloadSpec.dockerInside,
      probe: container?.dockerInside,
    });
    const dockerFallback = dockerFallbackOf(dockerState) ?? null;
    // What to record once the launch went ahead: the fallback told (or none), unless its notice couldn't be queued.
    let dockerRecord: string | null | undefined = dockerFallback;
    await (dockerFallback
      ? dockerFallback !== dockerNotified
        ? this.addNotice(
            "docker_inside_unavailable",
            notices.dockerInsideUnavailable(dockerFallback),
          )
        : Promise.resolve()
      : this.d.store.dropPendingNotice(this.agent.id, "docker_inside_unavailable").then((ids) => {
          for (const id of ids) this.dropQueued(id);
          if (ids.length) this.publishQueue();
        })
    ).catch((err) => {
      dockerRecord = undefined; // not told: the next start tries again
      this.d.log.error(
        { err, agent: this.agent.handle },
        "queuing the Docker inside notice failed",
      );
    });
    // T-12: a re-create onto another tag of Brownie's default image is told once; a custom image never is.
    const movedTo =
      container?.previousImage && effective.sources.image === "default"
        ? movedDefaultTag(container.previousImage, container.image)
        : undefined;
    if (movedTo)
      await this.addNotice("image_updated", notices.imageUpdated(movedTo)).catch((err) =>
        this.d.log.error({ err, agent: this.agent.handle }, "queuing the image notice failed"),
      );
    let proc: HarnessProcess;
    try {
      // The harness runs where the runner puts it: its isolation's transport into the ready workload (spec §12.1).
      const transport = (s: AgentRuntimeSpec, args: string[]) =>
        runner.isolation.transport(workload, s, args);
      proc = this.d.harnesses
        .get(spec.harness.id)
        .driver.start(
          spec,
          resumeSessionId
            ? { transport, resumeSessionId }
            : fork
              ? { transport, fork }
              : { transport },
        );
    } catch (err) {
      this.leaveWorkspace(); // no process was launched: its count in the workspace goes
      throw err;
    }
    this.tokenGens.set(proc, generation);
    onLaunched();
    this.proc = proc;
    this.procHarness = spec.harness.id;
    this.started = effective;
    this.browserLastOn = browserOn(effective.doc);
    this.dockerInsideState = dockerState;
    this.dockerOn = dockerSettingOn(effective.doc);
    this.runningImage = container?.image;
    this.procStartedAt = procStartedAt;
    // This process runs on the config the changes describe.
    this.pendingChanges.clear();
    this.configChanges = [];
    this.otherRestartCause = false;
    this.procCredentialGeneration = credentialGeneration;
    this.procAccountEtag = accountEtag;
    this.procCredentialId = credentialId; // what prepareStart launched on, not the row (a spawned agent's differs)
    this.procRunner = runner;
    this.sessionStarted = false;
    this.stopping = false; // only reached with no stop() in progress: this is a fresh start after it completed
    this.afterExit = undefined;
    this.bg.clear();
    this.clearProgressTimer();
    this.crons = new Map();
    this.owedNotifications = 0;
    this.rawAbandoned = false;
    this.clearOwedBound();
    this.lastActivityAt = Date.now();
    // Pump first: its jobs queue behind this one, and if the append below fails the stop's `exited` is still consumed.
    this.liveState.newProcess();
    void this.pump(proc);
    void this.storeCommands(proc);
    void this.drainLive(proc); // every process, restarts and resumes included: the queue is unbounded
    if (container) {
      await this.append(null, {
        type: "container",
        action: container.action,
        image: container.image,
        imageId: container.imageId,
        ...(container.harnessVersions[spec.harness.id]
          ? { harnessVersion: container.harnessVersions[spec.harness.id] }
          : {}),
      });
    }
    await this.append(null, {
      type: "process_started",
      resumed: Boolean(resumeSessionId),
      reason,
    });
    this.persistActivity(); // after the event committed (S7 §10.2)
    this.journalProc = undefined; // a new process: its own journaled tree starts empty
    await this.persistJournal(); // the runner it started on, before anything can need to clean it up
    // Recorded once the launch went ahead: a start that threw before it leaves its notice pending and the next start
    // decides again (the same fallback refreshes that row; another state replaces or drops it).
    if (dockerRecord !== undefined && dockerRecord !== dockerNotified)
      await this.d.store
        .setDockerInsideNotified(this.agent.id, dockerRecord)
        .catch((err) =>
          this.d.log.error(
            { err, agent: this.agent.handle },
            "recording the Docker inside notice failed",
          ),
        );
    await this.snapshotJournal(proc);
    this.publishStatus();
    return true;
  }

  /** U3 §13.3: the process's command list, stored once `initialize` answers. Never in the event log. */
  private async storeCommands(proc: HarnessProcess) {
    try {
      const list = await proc.commands?.();
      if (!list) return;
      const { dropped } = await this.d.store.saveCommands(
        this.agent.id,
        list,
        proc.harnessVersion ?? null,
      );
      if (dropped)
        this.d.log.warn({ agent: this.agent.handle, dropped }, "dropped malformed command entries");
      this.d.bus.publish(this.agent.id, {
        type: "agent_commands_changed",
        agent: this.agentRef,
      });
    } catch (err) {
      this.d.log.warn({ err, agent: this.agent.handle }, "storing the command list failed");
    }
  }

  /**
   * Never two processes for one session (spec §12, §5.7): a start first reaps whatever `runtime_journal` still names
   * (a boot reap that failed keeps it), through the isolation of the runner the journal recorded (else this start's).
   * Only an isolation that snapshots its processes journals any, so this is a no-op elsewhere. When that reap fails,
   * the start fails `stop_failed` and keeps the slot (§9.6). Pids it signalled are carried into the new process's
   * journal, so a later reap still covers them.
   */
  private async reapBeforeStart(starting: Runner, j: RuntimeJournal | null) {
    this.recordedRunnerId = j?.runnerId;
    const pids = [...(j?.proc ? [j.proc] : []), ...(j?.descendants ?? [])];
    this.carriedPids = [];
    if (!pids.length) return;
    const runner = (j?.runnerId && this.d.runners?.byId(j.runnerId)) || starting;
    let done: CleanupResult | undefined;
    try {
      done = await runner.isolation.stop(await this.workloadRef(), this.agent.id);
    } catch (err) {
      this.d.log.error({ err, agent: this.agent.handle }, "reaping the previous process failed");
      // The slot and the cleanup target first: a failing DB write below must not free the slot of a running process.
      this.keepSlotAfterFailedStart = true;
      this.procRunner = runner; // Restart's cleanup reaps the journal again
      const message = previousProcessMessage(j?.proc?.pid);
      const logFailure = (e: unknown) =>
        this.d.log.error({ err: e, agent: this.agent.handle }, "recording stop_failed failed");
      // setErrored sets the in-memory truth first; the DB may be what failed.
      await this.setErrored(message, "stop_failed").catch(logFailure);
      await this.append(null, { type: "error", source: "spawn", message }).catch(logFailure);
      this.publishStatus();
      throw new AgentStartError(message);
    }
    if (done?.killedProcesses) this.carriedPids = pids;
    if (done) await this.append(null, { type: "cleanup", ...done });
  }

  /** A start failure before the launch: an `error` event and errored `start`, then the start error is thrown. */
  /**
   * A start whose move waits for the workspace's other sessions (runners spec §6.6, CPO clarification 29): nothing
   * failed, so no error row and no errored state (an earlier error is over: the next start runs on the new runner).
   * The agent shows the pending move; what is queued waits for the next start, which moves it.
   */
  private async waitForMove(err: MovePendingError): Promise<never> {
    this.pendingMove = { to: err.to, from: err.from };
    if (this.errored) {
      this.errored = false;
      this.lastError = undefined;
      this.errorKind = undefined;
      await this.d.store.clearErrored(this.agent.id);
      await this.forwardRecovered();
    }
    this.publishStatus();
    throw err;
  }

  private async failStart(err: unknown, what: string): Promise<never> {
    throw await this.recordStartFailure(err, what);
  }

  /** The `error` event and errored `start` of a failed start; returns the error to throw. */
  private async recordStartFailure(raw: unknown, what: string): Promise<AgentStartError> {
    const err =
      raw instanceof AgentStartError && this.agent.kind === "ephemeral"
        ? forSpawnedAgent(raw)
        : raw;
    const known = err instanceof AgentStartError;
    const message = known ? err.message : "The agent couldn't be prepared to start.";
    if (!known) this.d.log.error({ err, agent: this.agent.handle }, what);
    await this.append(null, {
      type: "error",
      source: "spawn",
      message,
      ...(known && err.fix ? { fix: err.fix } : {}),
      ...(known && err.detail ? { detail: err.detail } : {}),
    });
    // Runners spec §10.3: a start that found the account file unusable gets the same quiet notice row as a stream that
    // lost the sign-in.
    if (raw instanceof SignInLostStartError)
      await this.append(
        null,
        signInLostRow(HARNESS_OF_SIGN_IN[raw.kind], raw.kind, raw.credential),
      );
    await this.setErrored(message, "start");
    this.publishStatus();
    return known ? err : new AgentStartError(message);
  }

  /**
   * The runner isolation's `ensure` (Docker: `ContainerManager.ensure` in the owner's container chain, creating or
   * re-creating by spec hash, with the mounts and the very mount-check context `prepare` used, re-checked right before
   * the create or start; a spec change waits while another process of the workspace runs in it). A failure is a start
   * failure, and a workload this start may have started is stopped (spec §5.2).
   */
  private async ensureWorkload(runner: Runner, w: PreparedSpec["workload"]): Promise<Workload> {
    try {
      return await runner.isolation.ensure(w, new AbortController().signal);
    } catch (err) {
      // Ended while it started: not a start failure to record, as `refuseBeforeLaunch`'s.
      if (err instanceof AgentArchivedError || err instanceof AgentTerminatedError) {
        await this.stopUnlaunchedWorkload(runner);
        throw err instanceof AgentTerminatedError ? new AgentStartError(TERMINATED_START) : err;
      }
      // Removed after the pull check (spec §11.2): the start fails, and the image is forgotten so the next wake
      // checks and pulls it again.
      if (err instanceof ImageMissingError)
        this.d.onImageMissing?.({ runner: runner.name, ref: err.image });
      // A mount refused by the re-check keeps its own message ("Mount <path> isn't allowed: <reason>.").
      const startErr =
        err instanceof WorkspaceError
          ? new AgentStartError(err.message, err.fix, err.diagnosis)
          : dockerStartError(err);
      // The start failure first; a container stop that then fails makes it stop_failed (spec §9.6). The stop runs
      // even when recording the failure throws (the DB), so the container never outlives the start.
      try {
        throw await this.recordStartFailure(startErr, "starting the container failed");
      } finally {
        await this.stopUnlaunchedWorkload(runner);
      }
    }
  }

  /**
   * Stops the workload of a start that didn't launch (spec §5.2) through its isolation's `stop`, which leaves it
   * running while another process of the workspace runs in it (B1). False when the stop failed: the agent is then
   * `stop_failed` and keeps its slot (spec §9.6), so the slot isn't counted free while the workload may run.
   */
  private async stopUnlaunchedWorkload(runner: Runner): Promise<boolean> {
    try {
      await runner.isolation.stop(await this.workloadRef(), this.agent.id);
      this.leaveWorkspace();
      return true;
    } catch (err) {
      this.leaveWorkspace();
      this.d.log.error(
        { err, agent: this.agent.handle },
        "stopping the container of a start that didn't launch failed",
      );
      // The slot and the cleanup target first: a failing DB write below must not free the slot of a running container.
      this.keepSlotAfterFailedStart = true;
      this.procRunner = runner; // Restart's cleanup stops (or removes) this workload, whatever ran last
      // setErrored sets the in-memory truth first; the DB may be what failed.
      await this.setErrored(stopFailedMessage(undefined), "stop_failed").catch((e) =>
        this.d.log.error({ err: e, agent: this.agent.handle }, "recording stop_failed failed"),
      );
      this.publishStatus();
      return false;
    }
  }

  /**
   * Restart's last resort (spec §9.6): the workload force-removed through its isolation (Docker: the container). False
   * when it failed too, when the isolation has nothing stronger than its stop (Host), and when another process of the
   * workspace runs in it (B1): its container is never removed under it.
   */
  private async forceRemoveWorkload(): Promise<boolean> {
    try {
      const owner = await this.workloadRef();
      let removed = false;
      for (const r of this.cleanupRunners()) {
        const done = await r.isolation.remove(owner, { agentId: this.agent.id, force: true });
        if (done?.container === "removed") removed = true;
      }
      if (!removed)
        this.d.log.error(
          { agent: this.agent.handle },
          "the workload wasn't removed: nothing stronger than the stop, or another process of the workspace runs in it",
        );
      return removed;
    } catch (err) {
      this.d.log.error({ err, agent: this.agent.handle }, "removing the container failed");
      return false;
    }
  }

  /** The ref every frame names the agent by: read in `init()`; reading it earlier throws rather than yield an empty ref. */
  private agentRefValue: string | undefined;
  private get agentRef(): string {
    if (this.agentRefValue === undefined) throw new Error("the runtime was read before init()");
    return this.agentRefValue;
  }

  /** The agent's own ref, read once from `principals` (it never changes). */
  private refOnce?: Promise<string>;
  private ref(): Promise<string> {
    this.refOnce ??= this.d.store.refOfAgent(this.agent.id);
    return this.refOnce;
  }

  /** The workspace owner's id and ref (B1): its container is named by the ref and labelled with the id. */
  private async owner(): Promise<{ id: string; ref: string }> {
    const id = workspaceOwner(this.agent);
    return { id, ref: id === this.agent.id ? await this.ref() : await this.d.store.refOfAgent(id) };
  }

  /** The workspace owner as its runner's isolation names the workload (B1): the owner's id and ref. */
  private async workloadRef(): Promise<WorkloadRef> {
    const o = await this.owner();
    return { ownerId: o.id, ownerRef: o.ref };
  }

  /** The live processes of each workspace: the shared handle, or this runtime's own when none is wired. */
  private ownHosts?: WorkspaceHosts;
  private hosts(): WorkspaceHosts {
    if (this.d.hosts) return this.d.hosts;
    this.ownHosts ??= new WorkspaceHosts();
    return this.ownHosts;
  }

  /** This agent's process leaves its workspace's count (idempotent). Returns the processes left in it. */
  private leaveWorkspace(): number {
    return this.hosts().release(workspaceOwner(this.agent), this.agent.id);
  }

  /**
   * The runners a cleanup goes through: the last launched process's, else the one the journal recorded at its start;
   * every runner (each idempotent) when neither says. Never agent.yaml's: a hand edit changes the next start, never
   * how a running process is cleaned up. None when the recorded runner is no longer configured (`assertCleanable`).
   */
  private cleanupRunners(): Runner[] {
    if (this.procRunner) return [this.procRunner];
    const id = this.recordedRunnerId;
    if (!id) return this.d.runners?.all() ?? [];
    const recorded = this.d.runners?.byId(id);
    return recorded ? [recorded] : [];
  }

  /** A cleanup can't be done when the runner the journal names is gone: it fails (`stop_failed`), the journal kept. */
  private assertCleanable(runners: Runner[]) {
    if (!runners.length && this.recordedRunnerId)
      throw new Error(
        `The runner this agent last ran on (${this.recordedRunnerId}) isn't configured.`,
      );
  }

  /**
   * Spec §9.2 step 1: what the last process left, stopped through its runner's isolation (Host: the journal reap;
   * Docker: this process leaves the workspace, and the last one out stops the container). Undefined when nothing was
   * done; a throw means the stop failed.
   */
  private async cleanup(runners = this.cleanupRunners()): Promise<CleanupResult | undefined> {
    this.assertCleanable(runners);
    if (!runners.length) return undefined;
    const owner = await this.workloadRef();
    let done: CleanupResult | undefined;
    for (const r of runners) done = merged(done, await r.isolation.stop(owner, this.agent.id));
    return done;
  }

  /** Not recorded as a start failure: the agent isn't broken, it is being stopped (shutdown, archive). */
  private refuseWhileStopping() {
    if (this.stopsInProgress > 0 || this.noStart || this.slots.closing())
      throw new AgentStartError("The agent is being stopped.");
  }

  /** The last check before the launch: the stop latches, and an archive or termination that landed during prepare. */
  private refuseBeforeLaunch() {
    if (this.terminated) throw new AgentStartError(TERMINATED_START);
    if (this.archived) throw new AgentArchivedError(this.agent.handle);
    this.refuseWhileStopping();
  }

  /** S7 §8: REST compact, interrupt, restart and reset-session on a terminated agent (`409 agent_terminated`). */
  private refuseTerminated() {
    if (this.terminated) throw new AgentTerminatedError(this.agent.handle);
  }

  private async pump(proc: HarnessProcess) {
    try {
      await this.pumpEvents(proc);
    } finally {
      this.revokeToken(proc); // every exit path, even one whose `exited` event never arrived
    }
  }

  /**
   * U3 §11.2: the live loop, outside the serial job queue (no DB, no job), until the process's live queue ends. Events
   * of a process that is no longer current are drained and dropped.
   */
  private async drainLive(proc: HarnessProcess) {
    if (!proc.live) return;
    try {
      for await (const e of proc.live) {
        if (proc !== this.proc) continue;
        // A message's end retires what is still live under it: queued behind the rows already waiting for it, so the
        // retirement never reaches a client before the persisted text.
        if (e.type === "message_stop") {
          void this.run(async () => {
            if (proc === this.proc) this.applyLive(e);
          });
        } else this.applyLive(e);
      }
    } catch (err) {
      this.d.log.error({ err, agent: this.agent.handle }, "live event handling failed");
    }
  }

  private applyLive(e: LiveEvent) {
    try {
      this.liveState.apply(e);
    } catch (err) {
      this.d.log.error({ err, agent: this.agent.handle }, "a live event could not be applied");
    }
  }

  private publishLive(body: LiveFrameBody) {
    this.d.bus.publish(this.agent.id, { type: "live", agent: this.agentRef, ...body });
  }

  /** The whole live state as a `reset` frame (U3 §11.3): sent after a subscribe's replay and on `live_snapshot`. */
  liveSnapshot(): LiveFrame {
    return { type: "live", agent: this.agentRef, ...this.liveState.snapshot() };
  }

  /** The stdout line of a persisted event (U3 §11.2); unknown (a driver without lines) clears everything. */
  private lineOf(proc: HarnessProcess, e: HarnessEvent): number {
    return proc.lineOf?.(e) ?? Number.POSITIVE_INFINITY;
  }

  /**
   * Before a persisted row is published: its live block retires, so no frame published after the row holds it (U3
   * §11.2). A subscriber whose replay read the row just before this runs can still get it in its snapshot; the client
   * ignores a reset text for a key it already has a row for (§11.4).
   */
  private retireLive(e: AnyEvent) {
    if (e.type !== "assistant_text" && e.type !== "tool_call") return;
    if (e.parentCallId) return; // subagents never stream
    if (e.itemKey !== undefined) this.liveState.retire(e.itemKey);
  }

  /**
   * After a persisted row is published: the background tasks learn of a tool call or a finish, and a finished
   * subagent's live line goes (U3 §11.2, §12).
   */
  private endSubagentLive(e: AnyEvent, seq: number) {
    if (e.type === "tool_call") this.bg.toolCall(e, seq);
    else if (e.type === "background_task_finished") {
      const callId = this.bg.finished(e, Date.now());
      if (callId) this.liveState.finishSubagent(callId, { agent: true });
    } else if (e.type === "tool_result" && !e.parentCallId) {
      // An async (auto-backgrounded) call's result is the launch notice: it keeps running (§12).
      if (e.detail?.op === "subagent" && e.detail.async) return;
      this.liveState.finishSubagent(e.callId, { agent: this.bg.isAgentCall(e.callId) });
    }
  }

  private revokeToken(proc: HarnessProcess) {
    const generation = this.tokenGens.get(proc);
    if (generation === undefined) return;
    this.tokenGens.delete(proc);
    this.d.tokens.revoke(this.agent.id, generation);
  }

  private async pumpEvents(proc: HarnessProcess) {
    for await (const e of proc.events) {
      // The failure handling runs inside the same job, so it is ordered before the next event and `settled()` covers it.
      await this.run(async () => {
        try {
          await this.onEvent(proc, e);
        } catch (err) {
          await this.onJobFailure(proc, err);
        }
      });
    }
  }

  private async onJobFailure(proc: HarnessProcess, err: unknown) {
    this.d.log.error(
      { err, agent: this.agent.handle },
      "agent event handling failed; stopping the process",
    );
    this.sendClosingChat(); // a turn end that failed after its close committed still tells its humans
    if (this.deadProc === proc) {
      this.publishStatus(); // e.g. recording its exit failed: the in-memory state was still reset
      return;
    }
    this.deadProc = proc;
    if (proc === this.proc) this.beginForceStop({ kind: "internal" });
    else void proc.stop({ graceMs: 0 }); // already gone from the runtime (its exit is being recorded)
    // setErrored sets the in-memory truth first; the DB may be the thing that failed.
    await this.setErrored("Internal error while recording the session", "internal").catch(() => {});
    this.publishStatus();
  }

  private async onEvent(proc: HarnessProcess, raw: HarnessEvent) {
    // A harness's error text may echo a key (an OpenAI 401 names the key's prefix): it never reaches an event, the
    // Errored state or a forward as it is.
    const e: HarnessEvent =
      raw.type === "error"
        ? {
            ...raw,
            message: redactOutput(raw.message),
            ...(raw.detail !== undefined ? { detail: redactOutput(raw.detail) } : {}),
          }
        : raw.type === "exited"
          ? { ...raw, stderrTail: redactOutput(raw.stderrTail) }
          : raw;
    if (this.deadProc === proc && e.type !== "exited") return;
    if (proc !== this.proc && this.deadProc !== proc) return;
    if (e.type === "tool_call" && !e.parentCallId && this.loop) this.loop.didWork = true;
    switch (e.type) {
      case "session_started": {
        this.sessionStarted = true;
        const row = await this.d.store.agentByIdSystem(this.agent.id);
        if (!row?.sessionId) {
          await this.d.store.setSessionId(this.agent.id, e.sessionId);
          // A session's fork: every later start resumes its own session; its first turn end checks the copy (§7.5).
          if (this.pendingFork?.anchor)
            this.forkCheck = {
              anchor: this.pendingFork.anchor,
              ...(this.pendingFork.sourceId ? { sourceId: this.pendingFork.sourceId } : {}),
            };
          this.pendingFork = undefined;
        } else if (row.sessionId !== e.sessionId)
          this.d.log.error(
            { agent: this.agent.handle, stored: row.sessionId, got: e.sessionId },
            "session id changed",
          );
        // An errored agent's error clears only when its attempt succeeds (spec §9.2), not at session_started.
        await this.append(null, e);
        // `pending` is normal: init precedes the MCP connection. Only a missing entry or a failure is unavailable.
        if (e.mcpServers) {
          const brownie = e.mcpServers.find((m) => m.name === "brownie");
          if (!brownie || (brownie.status !== "connected" && brownie.status !== "pending")) {
            const status = brownie?.status ?? "missing";
            this.d.log.warn(
              { agent: this.agent.handle, status },
              "the Brownie MCP server isn't connected",
            );
            await this.append(null, { type: "mcp_unavailable", status });
          }
        }
        const flight = this.inFlight.splice(0);
        for (const batch of flight)
          await this.d.store.markDelivered(
            batch.map((m) => m.row.id),
            undefined,
            this.agent.id,
          );
        // A batch written before session_started was pending until now (I1 §6.5): its sender's chat changed.
        this.chatChanged(
          flight.flatMap((batch) =>
            batch.map((m) => (m.fromKind === "human" ? m.row.fromId : null)),
          ),
        );
        break;
      }
      case "turn_started": {
        // Viewport spec §5.3: a turn Brownie wrote nothing for (no batch, not a command's late turn) is
        // self-started. Read before the state below is reset.
        const selfStarted = this.awaiting.length === 0 && !this.rawAbandoned;
        const taskOwed = this.owedNotifications > 0;
        this.rawAbandoned = false;
        this.clearOwedBound(); // the bound only runs while no turn is open
        this.openTurnId = await this.d.store.openTurn(this.agent.id, this.procCredentialId ?? null);
        this.welcomeGiven = true;
        this.lastUsage = undefined;
        this.absorbed = [];
        this.turnStartedAt = (await this.append(this.openTurnId, e)).at;
        this.chatChanged(sendersOf(this.awaiting));
        // Viewport spec §5.2-§5.3: no turn runs while a human drives, pausing or held. The turn of a batch (or command)
        // written before the takeover began is stopped as an open turn at Take over is; a self-started one (a cron, a
        // task's notification) is also recorded, once, for the hand-back notice (D33). A cut restart stops its own.
        const t = this.takeover;
        if (
          t &&
          !this.restartNowPending &&
          (await this.interruptForTakeover(t.by)) &&
          selfStarted
        ) {
          const cause = this.selfStartedCause(taskOwed);
          const { at } = await this.append(this.openTurnId, {
            type: "viewport_turn_interrupted",
            by: t.by,
            ...cause,
          });
          t.skipped.push({
            at: new Date(at),
            ...(cause.cron ? { cron: cause.cron.humanSchedule } : {}),
          });
        }
        // I7 §9.2.1 step 2: the turn of a batch written before the cut restart began has started now.
        if (this.restartNowPending && !this.hold && !this.stopping) {
          await this.markTurnCut(); // Task 15b, as in cutRestartSteps
          try {
            await this.beginInterruptHold(this.restartNowPending.by);
          } catch (err) {
            // The process is going away: its exit clears the cut restart.
            if (!(err instanceof ProcessNotRunningError)) throw err;
          }
        }
        break;
      }
      case "usage":
        this.lastUsage = e;
        await this.append(this.openTurnId, e);
        break;
      case "turn_end": {
        this.bg.endTurn(); // a tool call that never started a task won't get one now
        // Every turn end sets it, so the last turn decides.
        if (this.loop) {
          this.loop.endedBadly =
            e.isError ||
            e.terminalReason?.startsWith("aborted") === true ||
            e.terminalReason === "process_stopped";
          // The loop's first turn decides who started it: the harness marks its own cron's turns `cron`.
          if (this.loop.turns++ === 0) this.loop.byOwnCron = e.originKind === "cron";
        }
        if (!e.isError) this.authRestarted = false;
        const turnId = this.openTurnId;
        // I9 §4.8: whether this turn end settles the batches written before it began (see the close below).
        const settles = !e.originKind || e.numTurns !== 0;
        // U3 §11.2: right after the turn_end row, in the same tick (no live patch in between), so the client clears its
        // live state first and the reset restores a block a self-started turn already began.
        const closing = sendersOf([...this.awaiting, ...this.absorbed]);
        const endSeq = (
          await this.append(turnId, e, undefined, () =>
            this.liveState.endBefore(this.lineOf(proc, e), { subagents: false }),
          )
        ).seq;
        if (turnId) {
          const close = {
            isError: e.isError,
            terminalReason: e.terminalReason,
            originKind: e.originKind,
            usage: this.lastUsage,
          };
          // S10 §5.2 (F1): the turn stamps the batches written before it began before the close, in the close's
          // transaction, so `attributeTask` sees them. I9 §4.8: every turn end settles them, a self-started one's (cron,
          // `/loop`, task notification, subagent hand-back) too: Claude takes an idle-written batch into whatever turn it
          // starts next, and a batch left waiting for an origin-less turn end would hold the barrier forever (no
          // delivery, "working", never hibernating). The trade-off: a batch written just after a self-started turn's
          // last tool boundary runs as its own next turn, so its stamp lands on the self-started turn and its own turn
          // is unattributed. That needs a write racing that boundary and stays within the neighbouring turn. The one
          // self-started turn known to read nothing is left out: a zero-turn result (`numTurns: 0`, no model call, the
          // orphan report after a resume) can't have taken a batch in. A self-started turn is never attributed.
          await this.d.store.closeTurnWith(
            turnId,
            close,
            settles ? this.awaiting.flatMap((b) => b.ids) : [],
            !e.originKind,
            endSeq,
          );
          if (settles) this.awaiting = [];
        }
        this.absorbed = []; // the stamp and the close committed: the batch is no longer working
        this.closingAfterLoop = [...(this.closingAfterLoop ?? []), ...closing]; // after `endLoopBeforeIdle`
        // The attempt's batch turn (spec §9.2): the first origin-less turn_end after its batch was written.
        if (!e.originKind && this.attempting && this.attemptBatchWritten && this.sessionStarted)
          await this.attemptSucceeded();
        this.openTurnId = undefined;
        this.turnStartedAt = undefined;
        this.lastActivityAt = Date.now();
        this.persistActivity(); // the turn_end event and the turn row are written (S7 §10.2)
        await this.oweNoticeIfCutOff();
        if (e.command === "compact" || (this.compactFailedSeen && !e.originKind)) {
          this.compactInFlight = false;
          this.compactFailedSeen = false;
          // I1 §7: decided once, here: failed if a `compact_failed` came since the compact was written.
          const own = this.selfCompact;
          this.selfCompact = undefined;
          if (own) await this.addNotice("compact_continue", notices.compactContinue(own));
        }
        // U3 §13.3: the command's turn (the first origin-less one after the write) ends its barrier.
        if (!e.originKind) {
          this.rawInFlight = false;
          this.rawAbandoned = false; // a command that ends with no turn_started (a local one) won't open one now
        }
        if (e.originKind === "task-notification")
          this.owedNotifications = Math.max(0, this.owedNotifications - 1);
        this.armOwedBound();
        if (e.originKind === "cron") await this.dropFiredOneShots();
        const carried = this.forkCheck ? await this.forkCarried(proc) : false;
        this.releaseHold();
        if (carried) break; // errored and stopping: nothing more goes to this process
        if (this.restartNowPending) await this.beginRestartNowStop();
        else await this.flush();
        this.maybeRestart();
        break;
      }
      case "background_tasks": {
        this.bg.set(e.tasks, Date.now());
        await this.append(this.openTurnId, e);
        await this.writeJournal();
        // Safe despite the empty set arriving before the notification turn: owedNotifications covers that turn.
        this.maybeRestart();
        break;
      }
      case "rate_limit_status":
        // Not a timeline event; a status write must never fail the turn.
        try {
          // The launch credential: the status is about the one the process runs on, even after an edit.
          if (this.procCredentialId)
            await this.d.store.recordRateLimit(
              this.procCredentialId,
              e,
              new Date(),
              this.procCredentialGeneration,
            );
        } catch (err) {
          this.d.log.error(
            { err, agent: this.agent.handle },
            "could not record the rate-limit status",
          );
        }
        break;
      case "compact_failed":
        if (e.trigger === "manual") {
          if (this.selfCompact) this.selfCompact.failed = true;
          if (this.compactInFlight) this.compactFailedSeen = true;
        }
        await this.append(this.openTurnId, e);
        break;
      case "rate_limited":
        await this.append(this.openTurnId, e);
        // A late event from a process that started before a replace is about the old value's account: no pause
        // (the turn is still cut off, so the turn end sends the continue notice at once).
        this.rateLimitedTurn = true;
        await this.pauseCredential(e);
        break;
      case "background_task_started":
        this.bg.started(e, Date.now());
        await this.append(this.openTurnId, e);
        await this.snapshotJournal(proc); // its process may detach from Claude's tree later
        break;
      case "background_task_finished":
        this.owedNotifications += 1;
        this.armOwedBound();
        await this.append(this.openTurnId, e);
        break;
      case "cron_created":
        this.crons.set(e.cronId, {
          recurring: e.recurring,
          humanSchedule: e.humanSchedule,
          nextFireAt: e.nextFireAt,
          createdAt: Date.now(),
          durable: e.durable === true,
        });
        await this.append(this.openTurnId, e);
        await this.writeJournal();
        break;
      case "cron_deleted":
        this.crons.delete(e.cronId);
        await this.append(this.openTurnId, e);
        await this.writeJournal();
        this.cronsMayHaveEnded();
        break;
      case "error": {
        // A credential's fault names the credential the process ran on, on the row itself (spec §16 S9).
        const identity =
          e.fix === "credentials" && this.procHarness !== undefined && this.procCredentialId
            ? await this.d.store.credentialIdentity(this.procCredentialId).catch(() => undefined)
            : undefined;
        await this.append(
          this.openTurnId,
          identity ? { ...e, credential: { name: identity.name, kind: identity.kind } } : e,
        );
        if (await this.credentialFailure(proc, e, identity)) break;
        if (!this.sessionStarted && (e.source === "resume" || e.source === "spawn")) {
          // Read before `setErrored` clears it: only the restore's own failing attempt ends an ex-main again.
          const restoreFailed = this.attempting && this.attemptReason === "ex_main_restore";
          // Spec §9.3: the failed result of whichever attempt started it; never an automatic attempt of its own.
          const kind: ErrorKind =
            e.source === "spawn"
              ? "start"
              : this.procHarness !== undefined &&
                  this.d.harnesses.get(this.procHarness).isResumeUnrecoverable(e)
                ? "resume_unrecoverable"
                : "resume";
          await this.setErrored(e.message, kind);
          this.stopFailing(proc);
          if (restoreFailed && (kind === "resume" || kind === "resume_unrecoverable"))
            this.endFailedExMain();
        }
        break;
      }
      case "exited": {
        // A process's end ends its loop with no hint; a recovery or restart starts a fresh loop with the new process.
        const wasCurrent = proc === this.proc;
        if (wasCurrent) this.loop = undefined;
        try {
          // A reminder still queued wakes the agent (delivered like a message), but the woken loop is a hint loop. Set
          // before `onExited`: the wake starts that loop inside it, which reads the hint as it begins.
          if (wasCurrent && this.queue.some(isReminder)) this.nextLoopByHint = true;
          await this.onExited(proc, e);
          // Nothing woke (the reminder was dropped or nothing starts): the next loop is a normal one.
          if (this.nextLoopByHint && this.status() === "idle") this.nextLoopByHint = false;
        } finally {
          // A crash restart inside onExited already started the next process, which cleared the live state.
          if (!this.proc || this.proc === proc) {
            this.bg.clear();
            this.clearProgressTimer();
            this.liveState.endBefore(this.lineOf(proc, e), { subagents: true });
          }
          // Browser spec §4.2: the process ended (a hibernate, a crash), so the browser sleeps unless something still
          // holds it (a new start in flight, a takeover, an open request). After the exit's wake or recovery began.
          this.browserHook("reevaluate", (b) => b.reevaluate(this.agent.id));
        }
        this.maybeRestart();
        break;
      }
      default:
        await this.append(this.openTurnId, e);
    }
    try {
      await this.endLoopBeforeIdle(); // before the frame: a due reminder keeps the agent working
    } finally {
      this.sendClosingChat();
    }
    this.publishStatus();
  }

  /** The Chat frame of a turn end, held until the loop's end decision (see `closingAfterLoop`); exactly once. */
  private sendClosingChat() {
    const closing = this.closingAfterLoop;
    this.closingAfterLoop = undefined;
    if (closing) this.chatChanged(closing);
  }

  /**
   * A restored ex-main couldn't resume its conversation: the server ends it again. Not awaited: the archive stops this
   * very runtime, and this job is the one that would wait for it. Its failure is logged; it stays errored.
   */
  private endFailedExMain() {
    const ended = this.d.onExMainResumeFailed;
    if (!ended) return;
    void ended(this.agent.id).catch((err: unknown) =>
      this.d.log.error({ err, agent: this.agent.handle }, "ending a failed ex-main restore failed"),
    );
  }

  /**
   * The process failed in a way that errors the agent: it stops, and its exit never wakes the errored agent. A hibernate
   * under way (stop(), a shutdown) keeps its intent: its exit still does what it must. Any other intent (a restart's)
   * becomes failed_start.
   */
  private stopFailing(proc: HarnessProcess) {
    this.failingProc = proc;
    if (this.afterExit?.kind === "hibernate") return;
    this.stopping = true;
    this.afterExit = { kind: "failed_start" };
    this.watchStop(proc, proc.stop({ graceMs: 1000 }), "failed start stop failed");
  }

  /**
   * Spec §8.3: an error the adapter calls the credential's fault (a spend limit, a rejected key) errors the agent with
   * the adapter's words and stops its process; nothing retries it, since a retry burns nothing but time. A rejected
   * key also marks the credential the process launched with. False for any other error.
   */
  private async credentialFailure(
    proc: HarnessProcess,
    e: Extract<HarnessEvent, { type: "error" }>,
    /** The process's credential, as read when the error came; undefined when it couldn't be read. */
    identity: Awaited<ReturnType<EventStore["credentialIdentity"]>> | undefined,
  ): Promise<boolean> {
    if (this.procHarness === undefined || e.fix !== "credentials") return false;
    const startEtag = this.procAccountEtag;
    const signIn = this.d.signInLost;
    const credentialKind = identity?.kind;
    const signInKind = isSignInKind(credentialKind) ? credentialKind : undefined;
    const account =
      signInKind && identity?.accountKey && signIn
        ? {
            key: identity.accountKey,
            ...(await signIn
              .stateOf(signInKind, identity.accountKey)
              .catch(() => ({ marked: false }))),
          }
        : undefined;
    const credential = identity
      ? { kind: identity.kind, name: identity.name, ...(account ? { account } : {}) }
      : undefined;
    const bad = this.d.harnesses.get(this.procHarness).classifyCredentialError?.(e, {
      handle: this.agent.handle,
      ...(credential ? { credential } : {}),
    });
    if (!bad) return false;
    if (bad.unmatched) this.d.log.info({ agent: this.agent.handle }, bad.unmatched);
    // Runners spec §10.3: a refresh failure never marks a fresher sign-in lost. `confirm` ignores a report the account
    // file has moved on from, and otherwise has the server refresh the account; only that refresh marks it lost (and
    // raises the item). Anything short of lost restarts the agent once, which adopts the file from disk.
    let lost = bad.lostSignIn !== undefined;
    if (bad.refreshFailed && signIn) {
      const { account: key, reason } = bad.refreshFailed;
      this.d.log.info(
        { agent: this.agent.handle, account: key, reason },
        "chatgpt.refresh_reported",
      );
      const verdict = await signIn.confirm(key, startEtag).catch((err: unknown) => {
        this.d.log.error({ err, agent: this.agent.handle }, "could not weigh the refresh failure");
        return "good" as const;
      });
      lost = verdict === "lost";
    }
    if (lost && credential && signInKind) {
      // Runners spec §10.3: no retry (the sign-in is gone). The agent errors, its quiet notice row links to Settings →
      // Credentials, and the account's one Inbox item counts it (`SignInLost` marks the credential lost).
      await this.setErrored(bad.message, "start");
      await this.append(
        this.openTurnId,
        signInLostRow(this.procHarness, signInKind, credential.name),
      );
      // A ChatGPT sign-in already marked lost raises here; one the server's refresh just found lost was raised by it.
      // A Google sign-in's refusal marks it lost here, while its token file is still the one this process started on.
      if (bad.lostSignIn !== undefined)
        await signIn
          ?.raise(
            signInKind,
            bad.lostSignIn,
            signInKind === "google" ? { etag: startEtag } : undefined,
          )
          .catch((err: unknown) =>
            this.d.log.error(
              { err, agent: this.agent.handle },
              "could not raise the lost sign-in's Inbox item",
            ),
          );
      this.stopFailing(proc);
      return true;
    }
    // A stop already in flight (a hibernate, a stop, a shutdown, or this episode's own retry) keeps its intent: the
    // error is dropped, never acted on, so beginForceStop cannot overwrite afterExit and a second error from the
    // dying process cannot error the agent without a real retry.
    if (bad.retryOnce && this.stopping) return true;
    if (bad.retryOnce && !this.authRestarted) {
      // Review Focus 5: one silent restart per episode (the exit redelivers what was cut and resumes the thread).
      this.authRestarted = true;
      await this.markAttempting("auth_retry");
      this.beginForceStop({ kind: "restart", by: "@brownie" }, { graceMs: 0, termWaitMs: 3000 });
      return true;
    }
    await this.setErrored(bad.message, "start");
    // Runners spec §10.3: a ChatGPT sign-in is marked only as lost, by the server's refresh or `SignInLost`, never
    // rejected here: a refresh failure weighed stale or good, or an unmatched 401, errors the agent and marks nothing.
    if (bad.rejected && this.procCredentialId && identity?.kind !== "chatgpt")
      await this.d.store
        .markCredentialRejected(this.procCredentialId, bad.message)
        .catch((err: unknown) =>
          this.d.log.error(
            { err, agent: this.agent.handle },
            "could not mark the credential rejected",
          ),
        );
    this.stopFailing(proc);
    return true;
  }

  /**
   * I1 §6.3: an exit closes the open turn, stamping the written batch it started with (a message-started turn). A
   * written batch with no turn opened gets a zero-length errored turn, so the message still has an outcome.
   */
  private async closeExitedTurn(
    openTurnId: string | undefined,
    stampIds: string[],
    usage: Extract<HarnessEvent, { type: "usage" }> | undefined,
    credentialId: string | null,
    e: Extract<HarnessEvent, { type: "exited" }>,
  ): Promise<void> {
    const close = {
      isError: !e.expected,
      terminalReason: e.expected ? "process_stopped" : "process_exited",
    };
    if (openTurnId)
      return this.d.store.closeTurnWith(openTurnId, { ...close, usage }, stampIds, true);
    if (!stampIds.length) return;
    const turnId = await this.d.store.openTurn(this.agent.id, credentialId);
    await this.d.store.closeTurnWith(turnId, close, stampIds, true);
  }

  private async onExited(proc: HarnessProcess, e: Extract<HarnessEvent, { type: "exited" }>) {
    this.revokeToken(proc);
    // S7 §8 step 4: the exit path is chosen by the latch, not by the recorded intent (markStopFailed overwrites it with
    // `internal`, and a crash exit may arrive before the stop job recorded one). A forced stop that never wakes.
    const terminating = this.terminated;
    const intent = this.afterExit;
    this.afterExit = undefined;
    this.restartPending = false;
    this.clearRestartNow();
    const wake = this.pendingWake; // honoured by a hibernate exit below; every other exit drops it
    this.pendingWake = false;
    const credentialApplied = this.pendingChanges.has(CREDENTIAL_CHANGED);
    const browserTurnedOff = this.configChanges.includes(BROWSER_TURNED_OFF);
    const browserProxyChanged = this.configChanges.some(isBrowserProxyChange);
    this.credentialPendingNoted = false;
    this.pendingChanges.clear();
    this.configChanges = [];
    this.otherRestartCause = false;
    this.stopCronsPending = undefined; // the crons die with the process anyway (S9 §10.3)
    // Browser spec §4.6: the config restart applying the setting turned off removes the container (graceful close
    // first). An ended agent's own remove (`ended`) is the archive's and terminate's.
    // The setting off wins over a takeover or an open request by design, as at boot reconcile.
    if (browserTurnedOff && !terminating)
      this.browserHook("remove", (b) => b.remove(this.agent.id, "setting_off"));
    // Spec §9: a proxy change sleeps it gracefully (asked here, ahead of any start the exit leads to): the next start
    // rewrites proxy.conf, and a new proxy type recreates the container through the spec hash. Refused while a person
    // holds the browser, the manager runs it when the hold clears.
    else if (browserProxyChanged && !terminating)
      this.browserHook("sleep", async (b) => void (await b.sleep(this.agent.id, "config")));
    const attemptOwed = this.attemptOwedAtExit; // only this process's exit honours it
    this.attemptOwedAtExit = undefined;
    if (this.escalationTimer) clearTimeout(this.escalationTimer);
    this.escalationTimer = undefined;
    // Spec §9.1: no recorded intent and not expected, whether or not the agent is errored or attempting.
    const crash = !terminating && !intent && !e.expected;
    // Leftovers are cleaned up after a crash, an escalation, a Restart's force stop and a termination (spec §9.2, §9.6,
    // §9.7, §12; S7 §8).
    const forced = crash || intent?.kind === "restart" || this.escalated.has(proc) || terminating;
    const lost = this.lostSnapshot(); // before the tasks and crons are reset below
    // A hibernate that cut work short (in practice shutdown or archive: the others wait for idle) also reaps: a
    // `setsid` task outlives Claude's exit, and its journal is cleared below (spec §12, §18.3: nothing survives close).
    const cutShort =
      intent?.kind === "hibernate" && (intent.lost.tasks.length > 0 || lost.tasks.length > 0);
    // Neither a code nor a signal: the channel to the process was lost, so it may run on.
    const unseen = e.code === null && e.signal === null;
    const reap = forced || cutShort || unseen;
    // A sandboxed workload outlives the harness (Docker: Claude's exit leaves `sleep infinity` and any background
    // process running in the container), so it is stopped at every exit, before the slot goes back (spec §5.2, §6.4,
    // §11.3). An unsandboxed one (Host) is the machine itself: only what the exit may have left is reaped.
    const stopsEveryExit = this.cleanupRunners().some((r) => r.isolation.capabilities.sandboxed);
    // Task 15b: an ambient task (never named in a notice) died with the process; the restart's notice says so.
    const ambient = this.bg.ambientLive();
    this.bg.clear(); // tasks and crons die with the process
    this.clearProgressTimer();
    this.crons = new Map();
    this.owedNotifications = 0;
    this.rawAbandoned = false;
    this.clearOwedBound();
    // Reset the in-memory state first, so the runtime can restart even if recording the exit fails (DB down).
    const rolledBack = this.inFlight.splice(0);
    const openTurnId = this.openTurnId;
    // Task 15b: this stop cut a turn short (recorded before it), or the process died with one open (a crash, OOM).
    const cut = this.turnCut || Boolean(openTurnId);
    this.turnCut = false; // read once: the journal written below drops it
    const usage = this.lastUsage;
    // Unconfirmed batches re-enter the head in their original order (spec §8.3 rule 7). A terminated agent's are
    // rejected below instead (S7 §8 step 4).
    if (!terminating) this.queue.unshift(...rolledBack.flat());
    // Notices go ahead of rolled-back batches (spec §9.5); a stable partition keeps each group in order.
    this.queue = [...this.queue.filter(isNotice), ...this.queue.filter((e) => !isNotice(e))];
    this.openTurnId = undefined;
    this.turnStartedAt = undefined;
    this.releaseHold();
    this.compactInFlight = false;
    this.compactFailedSeen = false;
    this.rawInFlight = false;
    this.selfCompact = undefined; // no notice: the restart's own notice covers it
    // A batch written after session_started whose turn hadn't begun: delivered but never answered (lost work).
    const batchUnanswered = this.awaiting.length > 0;
    // Stamped by the close below (I1 §6.3). A batch written before session_started is still in `rolledBack`: it was
    // never delivered, goes back to pending (or is rejected) and gets no stamp or turn of its own.
    const rolledIds = new Set(rolledBack.flat().map((m) => m.row.id));
    const unansweredIds = this.awaiting.flatMap((b) => b.ids).filter((id) => !rolledIds.has(id));
    const closingBatches = [...this.awaiting, ...this.absorbed];
    const credentialId = this.procCredentialId ?? null; // cleared below, the close still records it
    this.awaiting = [];
    this.absorbed = [];
    // The process is gone: unconfirmed rows are redelivered as pending, so nothing carries over.
    if (this.proc === proc) {
      this.proc = undefined;
      this.procCredentialId = undefined;
      this.procCredentialGeneration = undefined;
      this.procAccountEtag = undefined;
      this.started = undefined;
      this.runningImage = undefined;
      this.procStartedAt = undefined;
    }
    this.sessionStarted = false;
    const live = { turnOpen: cut, batchUnanswered, lost };
    const policy = crash ? this.onCrash(e, live) : "none";
    let keepSlot = false;
    this.closing = closingBatches;
    try {
      // S10 §11: close the turn before the cleanup, which can take seconds (a Docker stop). A status frame published
      // meanwhile already says turnOpen false, so the row must be closed by then. A failed close must not skip the
      // cleanup: it is rethrown where the close used to be.
      const closeFailure = await this.closeExitedTurn(
        openTurnId,
        unansweredIds,
        usage,
        credentialId,
        e,
      ).then(
        () => undefined,
        (err: unknown) => ({ err }),
      );
      this.closing = undefined; // the stamp and the close settled: the outcome is readable
      this.chatChanged(sendersOf(closingBatches));
      // Terminated: Docker removes the container rather than stopping it (S7 §8 step 4).
      if (terminating) keepSlot = !(await this.terminationCleanup());
      else if (reap || stopsEveryExit) keepSlot = !(await this.cleanUpLeftovers(crash, forced));
      else this.journalProc = undefined; // a clean exit: nothing of it is left to reap
      this.leaveWorkspace(); // the process is gone from its workspace's count (the Docker stop already took it out)
      if (!terminating) await this.oweNoticeIfCutOff(); // the exit ended a turn the rate limit cut off
      for (const batch of rolledBack) {
        const ids = batch.map((m) => m.row.id);
        if (terminating)
          for (const id of ids) this.chatChanged([await this.d.store.markRejected(id)]);
        else await this.d.store.markPending(ids);
        await this.append(null, {
          type: "delivery_failed",
          messageIds: ids,
          reason: e.expected
            ? "stopped before the session started"
            : "the agent process exited before the session started",
        });
      }
      if (closeFailure) throw closeFailure.err;
      await this.append(null, e);
      // Task 15b: exactly one nudge per cut-off turn, ahead of this exit's other notices (a batch is in creation order).
      // `createNotice` keeps one pending row per kind: a Restart now's (queued before its stop) or a boot's after a
      // server crash is refreshed, never doubled. Not for an archive or a termination.
      if (cut && !terminating && !(intent?.kind === "hibernate" && intent.reason === "archived"))
        await this.addNotice("turn_cut_off", notices.turnCutOff({ ambient }));
      if (terminating) await this.reportLostWork("terminated", lost);
      else if (intent?.kind === "hibernate") {
        await this.recordLostWork(intent, cut, wake, ambient);
        await this.append(null, {
          type: "hibernated",
          reason: intent.reason,
          ...(intent.reason === "crons_stopped" && intent.by ? { by: intent.by } : {}),
          ...(intent.reason === "moved" && intent.runner && intent.by
            ? { runner: intent.runner, by: intent.by }
            : {}),
          ...(intent.reason === "warm_window"
            ? { idleMinutes: Math.round((Date.now() - this.lastActivityAt) / 60_000) }
            : {}),
        });
      }
      if (intent?.kind === "restart" && !terminating) await this.reportLostWork("restart", lost);
      if (
        credentialApplied &&
        !terminating &&
        (intent?.kind === "restart" ||
          (intent?.kind === "hibernate" && intent.reason === "apply_changes"))
      )
        await this.append(null, { type: "restart_applied", cause: "credential" });
      if (policy !== "none" && policy !== "hibernated")
        await this.recordCrash(e, policy, live, keepSlot, ambient);
      // A crash keeps the journal's tasks and crons (the lost work is reported from them); a reap drops its pids.
      if (!crash) await this.writeJournal();
      else {
        this.journalAmbient = false; // the ambient died with the process; its notices said so
        await this.persistJournal();
      }
    } finally {
      this.closing = undefined;
      this.publishQueue();
      // Every exit gives the slot back once it is recorded (spec §5.2), even when recording failed; a crash whose
      // cleanup failed keeps it (stop_failed, §9.6).
      if (!keepSlot) this.slots.release(this.agent.id);
    }
    if (keepSlot) {
      // The cleanup failed: stop_failed (§9.6), no wake; a Restart's attempt ends here.
      if (this.attemptReason) await this.endAttemptIfNothingStarts(this.attemptReason);
      return;
    }
    if (terminating) return; // never a wake after a terminated agent's exit (S7 §8 step 4)
    // failed_start and internal never wake; a crash makes one automatic attempt only when work was lost (§9.2).
    const canAttempt = !keepSlot && this.stopsInProgress === 0 && !this.slots.closing();
    if (policy === "recover" && !keepSlot) {
      if (canAttempt) {
        await this.forwardFact("crashed"); // one automatic recovery is under way (S6 §9.1)
        await this.beginAttempt("crash_recovery", false);
      } else await this.forwardErrored(); // no attempt can begin: errored with none pending
    } else if ((intent?.kind === "failed_start" || intent?.kind === "internal") && attemptOwed) {
      // A human's message arrived while the failing process was still exiting (spec §9.2 step 5).
      if (canAttempt && this.messageStartsAttempt() && this.hasDeliverable())
        await this.beginAttempt(attemptOwed, false);
    } else if (intent?.kind === "hibernate") {
      if (
        intent.reason !== "shutdown" &&
        intent.reason !== "archived" &&
        intent.reason !== "moved"
      ) {
        // Only an apply-restart (or Stop crons taking it over) restarts for config: a self-edit's wake, or crons it lost.
        const applies = intent.reason === "apply_changes" || intent.reason === "crons_stopped";
        const configWake =
          applies && (wake || (intent.reason === "apply_changes" && intent.lost.crons.length > 0));
        await this.wakeAfterExit(configWake ? "apply_changes" : "queued_items");
      }
    } else if (intent?.kind === "restart" && this.attempting && this.attemptReason) {
      // Restart or Start a new session: the attempt's wake; if none can start now, the attempt ends.
      const reason = this.attemptReason;
      await this.wakeAfterExit(reason);
      await this.endAttemptIfNothingStarts(reason);
    }
  }

  /**
   * The lost-work part of a hibernate's `exited` job (spec §6.4): `background_work_lost`, then the notice the next
   * start delivers (server-restarted for a shutdown that cut work short, restart-crons for an apply-restart).
   */
  private async recordLostWork(
    intent: Extract<AfterExit, { kind: "hibernate" }>,
    turnWasOpen: boolean,
    wake: boolean,
    ambient: boolean,
  ) {
    const { reason, lost } = intent;
    const anyLost = lost.tasks.length > 0 || lost.crons.length > 0;
    if (reason !== "warm_window") await this.reportLostWork(reason, lost, intent.by);
    // Task 15b: a cut turn's nudge (and ambient line) is `turn_cut_off`'s; this notice then only names stopped tasks.
    if (reason === "shutdown" && (turnWasOpen ? lost.tasks.length > 0 : anyLost || ambient))
      await this.addNotice(
        "server_restarted",
        notices.serverRestarted({
          tasks: lost.tasks.map((t) => t.description || t.taskId),
          cutOff: turnWasOpen,
          ambient,
        }),
      );
    else if (wake && (reason === "apply_changes" || reason === "crons_stopped"))
      // I7 §9.5: the self-edit's one waking notice, replacing `restart_crons`. After Stop crons took the hibernate
      // over, the human's `crons_stopped` notice already lists them.
      await this.addNotice(
        "config_continue",
        notices.configContinue({
          crons: reason === "apply_changes" ? lost.crons.map((c) => c.humanSchedule) : [],
          ambient,
        }),
      );
    // Task 15b: an ambient task never holds an apply-restart, so its death is said (and wakes the agent to restart it).
    else if (reason === "apply_changes" && (lost.crons.length || ambient))
      await this.addNotice(
        "restart_crons",
        notices.restartCrons({ crons: lost.crons.map((c) => c.humanSchedule), ambient }),
      );
  }

  /** Spec §9.4: `background_work_lost` when live tasks or crons died, forwarded to the manager (S6 §9.1) unless archived. */
  private async reportLostWork(
    reason: "crash" | "restart" | "terminated" | Exclude<HibernateReason, "warm_window">,
    lost: LostWork,
    by?: string,
  ) {
    if (!lost.tasks.length && !lost.crons.length) return;
    await this.append(null, {
      type: "background_work_lost",
      reason,
      ...(reason === "crons_stopped" && by ? { by } : {}),
      ...lost,
    });
    // A human stopped the crons in the open (S9 Q13): their manager isn't told.
    if (reason !== "archived" && reason !== "crons_stopped")
      await this.forwardFact("work_lost", {
        lost: {
          tasks: lost.tasks.map((t) => t.description || t.taskId),
          crons: lost.crons.map((c) => c.humanSchedule),
        },
      });
  }

  /**
   * Inside the reload job, after the agent moved to another credential. The owed continue notice belonged to the
   * old credential's reset, which finds owed agents by their current credential: the flag is cleared rather than
   * left stranded (its text, "the rate limit on credential X reset", may not be true yet). Deliveries held by the
   * old pause go out now when the new credential isn't paused.
   */
  private async onCredentialChanged() {
    this.rateLimitedTurn = false;
    if (this.agent.rateLimitNoticeOwed) {
      await this.d.store.setNoticeOwed(this.agent.id, false);
      this.agent = { ...this.agent, rateLimitNoticeOwed: false };
      this.d.log.info(
        { agent: this.agent.handle },
        "credential changed while a continue notice was owed; the notice is dropped",
      );
    }
    if (this.proc) await this.flushOrStop("flush after a credential change failed");
  }

  /** A flush outside an API job: a failure with a process stops it (spec §11); without one it is only logged. */
  private async flushOrStop(what: string) {
    try {
      await this.flush();
    } catch (err) {
      if (this.proc) await this.onJobFailure(this.proc, err);
      else this.d.log.error({ err, agent: this.agent.handle }, what);
    }
  }

  /**
   * Spec §7.2: `resetsAt` (epoch seconds) is the window's end; missing, unparseable or past → 30 minutes, inexact.
   * The stored window may be longer (a later event extends, never shortens): the event reports the one in force.
   */
  private async pauseCredential(
    e: Extract<HarnessEvent, { type: "rate_limited" }>,
  ): Promise<boolean> {
    const now = Date.now();
    const reported = Number.isFinite(e.resetsAt) ? e.resetsAt * 1000 : Number.NaN;
    const exact = reported > now;
    if (!exact)
      this.d.log.warn(
        { agent: this.agent.handle, resetsAt: e.resetsAt },
        "rate limit reached but no reset time was reported; retrying in 30 minutes",
      );
    // The limit is the launch credential's account's, even if the agent was moved to another credential since.
    const credentialId = this.procCredentialId ?? liveCredentialId(this.agent);
    const p = await this.d.store.pauseCredential(
      credentialId,
      new Date(exact ? reported : now + RATE_LIMIT_FALLBACK_MS),
      exact,
      this.procCredentialGeneration,
    );
    if (!p) return false; // the credential was replaced since this process started
    await this.append(this.openTurnId, {
      type: "rate_limit_paused",
      credential: p.name,
      until: p.until.toISOString(),
      exact: p.exact,
    });
    this.slots.pause(credentialId, p.until, p.exact);
    return true;
  }

  /** Spec §7.3: a turn that saw a `rate_limited` event ended; owe one continue notice unless one is owed already. */
  private async oweNoticeIfCutOff() {
    if (!this.rateLimitedTurn) return;
    this.rateLimitedTurn = false;
    if (this.agent.rateLimitNoticeOwed) return;
    if (!this.credentialPaused()) {
      // No pause is left to end and deliver it (the credential was replaced meanwhile, or the event was stale): the
      // turn was cut off, so tell the agent to continue now.
      const id = this.procCredentialId ?? this.agent.startedCredentialId ?? undefined;
      const name = (id && (await this.d.store.credentialName(id))) || "credential";
      await this.append(null, { type: "rate_limit_reset", credential: name });
      await this.addNotice("rate_limit_reset", notices.rateLimitReset({ credential: name }));
      return;
    }
    await this.d.store.setNoticeOwed(this.agent.id, true);
    this.agent = { ...this.agent, rateLimitNoticeOwed: true };
  }

  /**
   * The crash policy (spec §9.2), decided synchronously so the in-memory state is right even if recording fails:
   * a crash during an attempt fails it; a crash that lost nothing is a plain hibernation; anything else is errored
   * and recovered by one automatic attempt.
   */
  private onCrash(
    e: Extract<HarnessEvent, { type: "exited" }>,
    live: CrashLive,
  ): "attempt_failed" | "hibernated" | "recover" {
    // The same order as the crash notice: the signal when there is one, else the exit code.
    const message = e.signal
      ? `Exited unexpectedly (${e.signal})`
      : e.code !== null
        ? `Exited unexpectedly (code ${e.code})`
        : "Exited unexpectedly";
    const policy = this.attempting
      ? "attempt_failed"
      : !live.turnOpen &&
          !live.batchUnanswered &&
          !live.lost.tasks.length &&
          !live.lost.crons.length &&
          !this.hasDeliverable()
        ? "hibernated"
        : "recover";
    if (policy === "hibernated") return policy;
    this.errored = true;
    this.lastError = message;
    this.errorKind = "crash";
    this.attempting = false;
    this.attemptReason = undefined;
    return policy;
  }

  /**
   * Spec §9.2 step 1 (and §9.6, §9.7): clean up leftovers first; a local reap clears the journal's pids. False when it
   * failed (the agent is then `stop_failed`, §9.6, and the journal keeps its pids for a later try). An archive waits
   * only its limit: a slower cleanup goes on by itself and is no failure, the journal kept for the next start's reap.
   */
  private async cleanUpLeftovers(crash: boolean, record = true): Promise<boolean> {
    let done: CleanupResult | undefined;
    let settled = false;
    const cleanup = this.cleanup().finally(() => {
      settled = true;
    });
    try {
      done = await (this.archived ? this.withinArchiveLimit(cleanup) : cleanup);
    } catch (err) {
      if (!settled) {
        const { log } = this.d;
        log.error({ err, agent: this.agent.handle }, "cleanup after an archive is slow");
        cleanup.catch((late: unknown) =>
          log.error({ err: late, agent: this.agent.handle }, "cleanup after an archive failed"),
        );
        return true;
      }
      const what = crash ? "cleanup after a crash failed" : "cleanup after a stop failed";
      // The cause names its source (e.g. the DB read of the journal, the Docker API), not only "the process".
      const why = err instanceof Error ? `: ${err.message}` : "";
      this.d.log.error({ err, agent: this.agent.handle }, `${what}${why}`);
      await this.setErrored(stopFailedMessage(undefined), "stop_failed");
      return false;
    }
    this.journalProc = undefined;
    this.carriedPids = [];
    // `cleanup` records leftovers after a crash, an escalation or a Restart (spec §15), not a hibernate's stop.
    if (done && record) await this.append(null, { type: "cleanup", ...done });
    return true;
  }

  /**
   * The durable side of the crash policy: errored (unless a failed cleanup made it stop_failed), the lost work
   * (spec §9.4, always), and for a recovery the crash notice (not when the cleanup failed: no attempt follows).
   */
  private async recordCrash(
    e: Extract<HarnessEvent, { type: "exited" }>,
    policy: "attempt_failed" | "recover",
    live: CrashLive,
    cleanupFailed: boolean,
    ambient: boolean,
  ) {
    if (!cleanupFailed)
      await this.d.store.setErrored(
        this.agent.id,
        this.lastError ?? "Exited unexpectedly",
        "crash",
      );
    const { tasks, crons } = live.lost;
    await this.reportLostWork("crash", live.lost);
    // S6 §9.1: a crash during an attempt is `errored` (a failed cleanup already was, as stop_failed); a recoverable
    // crash is `crashed`, never `errored`.
    if (policy === "attempt_failed" || cleanupFailed) {
      await this.forwardErrored();
      return; // only a human acts next
    }
    // Task 15b: a cut turn's nudge is `turn_cut_off` (queued by the exit, so it leads); this notice then only says the
    // exit cause and what stopped.
    await this.addNotice(
      "crash",
      notices.crash({
        exit: { code: e.code, signal: e.signal },
        tasks: tasks.map((t) => t.description || t.taskId),
        crons: crons.map((c) => c.humanSchedule),
        cutOff: live.turnOpen,
        ambient,
      }),
    );
  }

  /**
   * A wake at the end of an `exited` job, only with something to deliver. Re-checked here, not only when the stop
   * began: a stop(), archive or the closing latch may have landed while the exit was being recorded.
   */
  private async wakeAfterExit(reason: WakeReason) {
    if (!this.hasDeliverable() || this.proc) return;
    if (this.stopsInProgress > 0 || this.archived || this.noStart || this.slots.closing()) return;
    await this.wakeFromJob(reason);
  }

  /**
   * Stops the process for a pending restart once nothing would be lost (spec §6.5). Synchronous: it never awaits
   * the stop, because the `exited` that ends it is a job queued behind the caller.
   */
  private maybeRestart() {
    // S9 §10.3: a pending Stop crons wins over a pending apply-restart; it is evaluated at the same moments.
    if (this.stopCronsPending) {
      this.queueStopCronsCheck();
      return;
    }
    // An attempt in progress finishes first; its success ends with a turn_end, which calls this again.
    if (!this.restartPending || this.errored || this.attempting) return;
    this.beginHibernate("apply_changes");
  }

  /**
   * Internal primitive, call only inside this agent's own job (spec §6.4). Records the intent and starts the stop
   * without awaiting it; the `exited` job does the rest. False when refused.
   */
  private beginHibernate(
    reason: HibernateReason,
    opts: { graceMs?: number; termWaitMs?: number } = { graceMs: 3000, termWaitMs: 10_000 },
  ): boolean {
    const proc = this.proc;
    if (!proc || proc === this.deadProc || proc === this.failingProc) return false;
    const final = reason === "shutdown" || reason === "archived" || reason === "moved";
    if (this.stopping) {
      // A shutdown, archive or move takes over a hibernate already stopping: the same stop goes on, but its exit must
      // record the shutdown (notice, no wake) or the move (no wake). The snapshot stays the one taken when the stop
      // began. A move never replaces a shutdown or an archive: their exit records more, and wakes no more.
      if (!final || this.afterExit?.kind !== "hibernate") return false;
      const ending = this.afterExit.reason === "shutdown" || this.afterExit.reason === "archived";
      if (!(reason === "moved" && ending)) this.afterExit.reason = reason;
      this.restartPending = false;
      this.pendingWake = false;
      return true;
    }
    if (reason === "warm_window") {
      if (!this.hibernatable()) return false;
    } else if (reason === "apply_changes" && this.busy()) return false; // crons don't block it (spec §6.5)
    // Documented limit (Task 15b): a long-running non-ambient task (a dev server) holds an apply-restart indefinitely;
    // the way out is Configure's status line plus Restart now, which nudges with `turn_cut_off`. Ambient tasks never hold it.
    const intent: AfterExit = { kind: "hibernate", reason, lost: this.lostSnapshot() };
    this.stopping = true;
    this.afterExit = intent;
    if (this.openTurnId) this.turnCut = true; // journaled by the async callers (stop()); the turn row says it too
    this.watchStop(proc, proc.stop(opts), "hibernate stop failed");
    return true;
  }

  /** Internal primitive, call only inside this agent's own job: stop the current process now, never awaited. */
  private beginForceStop(
    intent: AfterExit,
    opts: { graceMs: number; termWaitMs?: number } = { graceMs: 0 },
  ): Promise<ExitInfo> | undefined {
    const proc = this.proc;
    if (!proc) return undefined;
    this.stopping = true;
    this.afterExit = intent;
    if (this.openTurnId) this.turnCut = true; // the open turn row is its durable record until the exit
    const stopping = proc.stop(opts);
    this.watchStop(proc, stopping, "force stop failed");
    return stopping;
  }

  /** Observes a deliberate stop outside the job (never awaited in one): a timed-out stop escalates (spec §9.6). */
  private watchStop(proc: HarnessProcess, stopping: Promise<ExitInfo>, what: string): void {
    void stopping.then(
      (r) => {
        if (r.timedOut) void this.escalate(proc);
      },
      (err) => this.d.log.error({ err, agent: this.agent.handle }, what),
    );
  }

  /** One escalation job per process (a hibernate and a stop() taking it over share it). Never rejects. */
  private escalate(proc: HarnessProcess): Promise<void> {
    let p = this.escalations.get(proc);
    if (!p) {
      p = this.run(() => this.escalateNow(proc)).catch((err) =>
        this.d.log.error({ err, agent: this.agent.handle }, "stop escalation failed"),
      );
      this.escalations.set(proc, p);
    }
    return p;
  }

  /**
   * Spec §9.6, inside a job: the stop timed out, so SIGKILL (local) or stop the container (Docker), then the exit's
   * own job runs with the recorded intent. A failed escalation, or no exit within 5 s, is `stop_failed`.
   */
  private async escalateNow(
    proc: HarnessProcess,
    o: { removeOnFailure?: boolean; sweep?: boolean } = {},
  ) {
    if (proc !== this.proc) return; // its exit was recorded meanwhile
    // A sandboxed workload's forced stop stops its sandbox (Docker: the container); else the process is SIGKILLed.
    const how = this.cleanupRunners().some((r) => r.isolation.capabilities.sandboxed)
      ? "container_stop"
      : "sigkill";
    this.d.log.warn({ agent: this.agent.handle, pid: proc.pid, how }, "stop timed out; escalating");
    // A sweep's retry of a stuck terminated agent records the escalation only the first time (one event per process,
    // not one per sweep); a user's Restart is a new act and always records.
    if (!(o.sweep && this.escalationRecorded.has(proc))) {
      this.escalationRecorded.add(proc);
      await this.append(null, { type: "stop_escalated", how }).catch((err) =>
        this.d.log.error({ err, agent: this.agent.handle }, "recording stop_escalated failed"),
      );
    }
    this.escalated.add(proc); // even a failed one: whenever it exits, the exit reaps
    try {
      await proc.forceKill();
    } catch (err) {
      this.d.log.error({ err, agent: this.agent.handle, pid: proc.pid }, "escalation failed");
      // Restart of a stop_failed Docker agent (spec §9.6): the container stop failed again, so remove it, which
      // ends the exec stream and with it the process.
      if (!(o.removeOnFailure && (await this.forceRemoveWorkload()))) {
        await this.markStopFailed(proc);
        return;
      }
    }
    if (proc !== this.proc) return;
    if (this.escalationTimer) clearTimeout(this.escalationTimer);
    const timer: ReturnType<typeof setTimeout> = setTimeout(() => {
      void this.run(async () => {
        if (this.escalationTimer !== timer) return;
        this.escalationTimer = undefined;
        if (proc === this.proc) await this.markStopFailed(proc);
      }).catch((err) => this.d.log.error({ err, agent: this.agent.handle }, "stop_failed failed"));
    }, ESCALATION_EXIT_MS);
    this.escalationTimer = timer;
  }

  /**
   * Spec §9.6: errored `stop_failed`, keeping the slot (a process may still run). A late exit releases the slot,
   * never wakes (intent `internal`) and leaves the agent errored. The Supervisor stops counting it as on its way out.
   */
  private async markStopFailed(proc: HarnessProcess) {
    this.deadProc = proc;
    this.afterExit = { kind: "internal" };
    this.restartPending = false;
    this.pendingWake = false;
    this.d.log.error({ agent: this.agent.handle, pid: proc.pid }, "the process can't be stopped");
    // setErrored sets the in-memory truth first; the DB may be what failed.
    await this.setErrored(stopFailedMessage(proc.pid), "stop_failed").catch(() => {});
    // Restart of a stop_failed agent makes one more escalation try (spec §9.6): don't cache this one.
    this.escalations.delete(proc);
    this.publishStatus();
  }

  /** What a stop now would kill (spec §6.4 step 3). */
  private lostSnapshot(): LostWork {
    return {
      // Every live non-ambient task dies with the process, awaited ones included (not only what the view shows).
      tasks: this.bg
        .view(() => undefined, false)
        .map(({ taskId, description }) => ({ taskId, description })),
      crons: [...this.crons].map(([cronId, c]) => ({ cronId, humanSchedule: c.humanSchedule })),
    };
  }

  private nonAmbient(): number {
    return this.bg.nonAmbient();
  }

  /**
   * Runs at the end of every job (spec §6.3): arms the warm timer when the agent is hibernatable, cancels it when
   * it isn't, and tells the Supervisor on the false→true edge. Also keeps the cron expiry timer. Never throws.
   */
  private updateWarmTimer() {
    const h = this.hibernatable();
    if (!h && this.warmTimer) {
      clearTimeout(this.warmTimer);
      this.warmTimer = undefined;
    } else if (h && !this.warmTimer) {
      this.warmArmedAt = Date.now();
      this.armWarmTimer(this.warmWindowMs());
    }
    this.updateCronExpiry();
  }

  /** The running process's own warm window (I2 §6.2); an inherited one, or none, reads the team default live (S10 §8.2, Q8). */
  private warmWindowMs(): number {
    const minutes =
      (this.ownWarmWindow() ? this.started?.config.warmWindowMinutes : undefined) ??
      this.d.defaultWarmWindowMinutes?.() ??
      DEFAULT_WARM_WINDOW_MINUTES;
    return minutes * 60_000;
  }

  /** The started config sets its own warm window (the resolver fills an inherited one in, marked `default`). */
  private ownWarmWindow(): boolean {
    return this.started?.sources.warmWindowMinutes === "agent";
  }

  /** Arms the warm timer to fire in `delayMs` (at once when ≤ 0). */
  private armWarmTimer(delayMs: number) {
    const timer: ReturnType<typeof setTimeout> = setTimeout(
      () => {
        void this.run(async () => {
          if (this.warmTimer !== timer) return; // cancelled, or a newer window began
          this.warmTimer = undefined;
          if (this.beginHibernate("warm_window")) this.publishStatus(); // re-checks hibernatable
        }).catch((err: unknown) =>
          this.d.log.error({ err, agent: this.agent.handle }, "the warm window job failed"),
        );
      },
      Math.max(0, delayMs), // at most a day (the window is capped at 1440 minutes)
    );
    this.warmTimer = timer;
  }

  /**
   * S10 §8.2: the default warm window changed. A started config that inherits the window re-arms its armed warm timer
   * from when it was armed (firing at once when that is past); one that holds a window keeps it.
   */
  async settingsChanged(): Promise<void> {
    await this.run(async () => {
      if (!this.ownWarmWindow() && this.warmTimer) {
        clearTimeout(this.warmTimer);
        this.warmTimer = undefined;
        const armedAt = this.warmArmedAt ?? Date.now();
        this.armWarmTimer(armedAt + this.warmWindowMs() - Date.now());
      }
    });
  }

  /** One timer at the earliest cron expiry, so a pin can't outlive Claude's own 7-day expiry. */
  private updateCronExpiry() {
    const at =
      this.crons.size && !this.noStart
        ? Math.min(...[...this.crons.values()].map((c) => c.createdAt)) + CRON_EXPIRY_MS
        : undefined;
    if (at === this.cronExpiryAt) return;
    if (this.cronExpiryTimer) clearTimeout(this.cronExpiryTimer);
    this.cronExpiryTimer = undefined;
    this.cronExpiryAt = at;
    if (at === undefined) return;
    this.cronExpiryTimer = setTimeout(
      () => {
        void this.run(async () => {
          this.cronExpiryAt = undefined; // the end of this job arms the next expiry, if any
          const now = Date.now();
          const before = this.crons.size;
          for (const [id, c] of this.crons)
            if (now - c.createdAt >= CRON_EXPIRY_MS) this.crons.delete(id);
          if (this.crons.size !== before) {
            await this.writeJournal();
            this.cronsMayHaveEnded();
            this.publishStatus();
          }
        }).catch((err: unknown) =>
          this.d.log.error({ err, agent: this.agent.handle }, "expiring crons failed"),
        );
      },
      Math.max(0, at - Date.now()),
    );
  }

  /** One-shots auto-delete with no `CronDelete` (S0): gone once their time passed and a cron turn ended after it. */
  private async dropFiredOneShots() {
    const now = Date.now();
    const before = this.crons.size;
    for (const [id, c] of this.crons)
      if (!c.recurring && c.nextFireAt <= now) this.crons.delete(id);
    if (this.crons.size !== before) {
      await this.writeJournal();
      this.cronsMayHaveEnded();
    }
  }

  /** Spec §6.1: armed only while no turn is open and a notification turn is owed. */
  private armOwedBound() {
    this.clearOwedBound();
    if (this.owedNotifications <= 0 || this.openTurnId || this.noStart) return;
    const timer: ReturnType<typeof setTimeout> = setTimeout(() => {
      void this.run(async () => {
        if (this.owedTimer !== timer) return;
        this.owedTimer = undefined;
        if (this.owedNotifications <= 0 || this.openTurnId) return;
        this.d.log.warn(
          { agent: this.agent.handle, owed: this.owedNotifications },
          "no notification turn within 30 s; no longer waiting for it",
        );
        this.owedNotifications = 0;
        this.maybeRestart();
        this.publishStatus();
      }).catch((err: unknown) =>
        this.d.log.error({ err, agent: this.agent.handle }, "the owed-notification bound failed"),
      );
    }, OWED_BOUND_MS);
    this.owedTimer = timer;
  }

  private clearOwedBound() {
    if (this.owedTimer) clearTimeout(this.owedTimer);
    this.owedTimer = undefined;
  }

  /** Writes runtime_journal's tasks and crons (spec §12) from the live state, merged with the process part. */
  private async writeJournal() {
    this.journalWork = this.lostSnapshot();
    this.journalAmbient = this.bg.ambientLive();
    await this.persistJournal();
  }

  /**
   * Task 15b, inside a job, before a stop that cuts the open turn short: the flag first (the exit reads it), then the
   * journal, so a boot after a server crash still sends the nudge. A failed journal write is logged: the exit, which
   * usually follows, needs only the flag.
   */
  private async markTurnCut() {
    this.turnCut = true;
    await this.persistJournal().catch((err: unknown) =>
      this.d.log.error({ err, agent: this.agent.handle }, "journaling the cut turn failed"),
    );
  }

  /** Task 15b: a recorded cut that no stop followed; the flag and the journal's `turnWasOpen` go, a failure logged. */
  private async clearTurnCut() {
    if (!this.turnCut) return;
    this.turnCut = false;
    await this.persistJournal().catch((err: unknown) =>
      this.d.log.error({ err, agent: this.agent.handle }, "clearing the cut turn failed"),
    );
  }

  /**
   * One write of the whole column (spec §12): the tasks/crons part, the local process part and the runtime the process
   * started with, when any changed; cleared once both parts are empty and no process runs.
   */
  private async persistJournal() {
    const { tasks, crons } = this.journalWork;
    const proc = withCarried(this.journalProc, this.carriedPids);
    // While a process runs, the journal always holds the runner it started on.
    const runner = this.procRunner ? { runnerId: this.procRunner.id } : {};
    const flags = {
      ...(this.turnCut ? { turnWasOpen: true as const } : {}),
      ...(this.journalAmbient ? { ambient: true as const } : {}),
    };
    const body =
      proc || tasks.length || crons.length || this.proc
        ? { ...runner, ...proc, tasks, crons, ...flags }
        : null;
    const json = JSON.stringify(body);
    if (json === this.journalJson) return;
    await this.d.store.setRuntimeJournal(
      this.agent.id,
      body ? { ...body, takenAt: new Date().toISOString() } : null,
    );
    this.journalJson = json;
    this.recordedRunnerId = body?.runnerId;
  }

  /**
   * Spec §12: snapshot the harness's process tree into the journal, where its runner's isolation tracks processes
   * (Host). A process on another machine (SSH Host) has no local pid: its isolation finds it by the spec's ref, which
   * named its pid file. Best effort: a failure (the process just exited, `ps` or the DB failed) is logged and never
   * stops the agent.
   */
  private async snapshotJournal(proc: HarnessProcess) {
    const isolation = this.procRunner?.isolation;
    if (!isolation?.snapshot || proc !== this.proc) return;
    try {
      const snap = await isolation.snapshot(proc.pid, this.agent.ref);
      if (!snap) return;
      this.journalProc = mergeSnapshot(this.journalProc, snap);
      await this.persistJournal();
    } catch (err) {
      this.d.log.warn(
        { err, agent: this.agent.handle, pid: proc.pid },
        "process journal snapshot failed",
      );
    }
  }

  /** Every 10 s while a turn is open or a background task is live: the only ways a descendant outlives Claude. */
  private updateSnapshotTimer() {
    const busy = Boolean(this.openTurnId) || this.bg.size > 0;
    if (!this.procRunner?.isolation.snapshot || !this.proc || !busy) {
      if (this.snapshotTimer) clearTimeout(this.snapshotTimer);
      this.snapshotTimer = undefined;
      return;
    }
    if (this.snapshotTimer) return;
    const timer: ReturnType<typeof setTimeout> = setTimeout(() => {
      void this.run(async () => {
        if (this.snapshotTimer !== timer) return;
        this.snapshotTimer = undefined; // the end of this job arms the next one while still busy
        if (this.proc) await this.snapshotJournal(this.proc);
      }).catch((err) =>
        this.d.log.error({ err, agent: this.agent.handle }, "journal snapshot job failed"),
      );
    }, JOURNAL_SNAPSHOT_MS);
    this.snapshotTimer = timer;
  }

  /** `by` is the sender as prose writes it: `@handle` for a human or an agent. */
  private async urgentInterrupt(by: string) {
    // idle → normal send; hold active → no second interrupt; a compact in flight is never interrupted (it
    // waits behind the barrier instead)
    if (!this.proc || !this.openTurnId || this.hold || this.compactInFlight) return;
    try {
      await this.beginInterruptHold(by);
    } catch (err) {
      // The process is going away: skip the interrupt and the hold. The message stays queued and the coming
      // `exited` cleans up; this is not an internal error.
      if (err instanceof ProcessNotRunningError) return;
      throw err;
    }
  }

  /** Open non-ambient background tasks on a harness whose only stop is the whole session's cancel. */
  private stopsBackgroundByCancel(): boolean {
    return (
      this.procHarness !== undefined &&
      this.nonAmbient() > 0 &&
      !this.d.harnesses.get(this.procHarness).harnessCapabilities.stopTask
    );
  }

  /**
   * U3 §6.3 (D1): the interrupt shared by Stop and an urgent send. Writes the control, sets the hold with its fallback,
   * appends the `control{interrupt}` event and publishes the queue, all in the caller's job, so a `turn_end` can't
   * slip in between. The callers check the guards (a process, an open turn, no hold, no compaction). A rejected
   * control write (`ProcessNotRunningError`) sets no hold and is rethrown for the caller to map.
   */
  private async beginInterruptHold(by: string): Promise<void> {
    if (!this.proc) return;
    await this.proc.control("interrupt");
    const hold = setTimeout(() => {
      this.d.log.warn(
        { agent: this.agent.handle },
        "no result within the interrupt hold timeout; sending anyway",
      );
      void this.run(async () => {
        if (this.hold !== hold) return; // already released (turn_end or exited); never release a newer hold
        this.releaseHold();
        try {
          await this.append(this.openTurnId, { type: "interrupt_unconfirmed" });
          if (this.restartNowPending) await this.beginRestartNowStop();
          else await this.flush();
          this.maybeRestart();
        } catch (err) {
          if (this.proc) await this.onJobFailure(this.proc, err);
          else
            this.d.log.error(
              { err, agent: this.agent.handle },
              "flush after the interrupt hold failed",
            );
        }
        this.publishStatus();
      }).catch((err: unknown) =>
        this.d.log.error({ err, agent: this.agent.handle }, "the interrupt hold job failed"),
      );
    }, this.d.holdTimeoutMs ?? 10_000);
    this.hold = hold;
    await this.append(this.openTurnId, { type: "control", cmd: "interrupt", by });
    this.publishQueue(); // queued items now read "stopping"
  }

  /** Ends the interrupt hold; the queue is republished so its items stop reading "stopping" (U3 §6.3). */
  private releaseHold() {
    if (!this.hold) return;
    clearTimeout(this.hold);
    this.hold = undefined;
    this.publishQueue();
  }

  /**
   * Strict FIFO from the head while allowed (spec §8.3). Never starts a process. Holds everything during a stop,
   * while the credential is paused (spec §7.2) and under a takeover (viewport spec §5.1); an urgent interrupt is
   * written outside the flush.
   */
  private async flush() {
    if (this.terminated) return; // S7 §8 step 1: no batch write once latched
    while (
      this.proc &&
      !this.terminated && // a latch set while a batch was being written stops the next one
      !this.stopping &&
      !this.restartNowPending && // a cut restart writes nothing to the old process (I7 §9.2.1 step 1)
      !this.held() &&
      !this.hold &&
      !this.compactInFlight &&
      !this.rawInFlight &&
      this.queue.length
    ) {
      const head = this.queue[0];
      if (!head) break;
      if (head.kind === "compact") {
        if (this.openTurnId || this.awaiting.length || this.inFlight.length) break;
        this.queue.shift();
        try {
          await this.proc.control("compact", head.focus);
        } catch {
          this.queue.unshift(head);
          break;
        }
        this.compactInFlight = true;
        this.compactFailedSeen = false;
        this.selfCompact = head.self ? { failed: false } : undefined;
        await this.append(null, {
          type: "control",
          cmd: "compact",
          by: head.by,
          ...(head.focus ? { arg: head.focus } : {}),
        });
        this.publishQueue();
        break;
      }
      if (head.kind === "raw") {
        if (this.openTurnId || this.awaiting.length || this.inFlight.length) break;
        await this.writeRaw(head);
        break;
      }
      const run: MessageEntry[] = [];
      while (this.queue[0]?.kind === "message") run.push(this.queue.shift() as MessageEntry);
      // I2 §7.3: a config notice newer than this process stays queued for the next one (it is passive, see below).
      const kept = run.filter((e) => this.forNextProcess(e));
      const batch = run.filter((e) => !kept.includes(e));
      // S9 §10.3: a passive item alone is never written; it waits for a batch with something else. A compact or a
      // command queued behind it goes ahead (flush otherwise cuts a batch at the first non-message entry).
      if (batch.every(isPassive)) {
        this.queue.unshift(...run);
        const at = this.queue.findIndex((e) => e.kind !== "message");
        if (at > 0 && this.queue.slice(0, at).every(isPassive)) {
          const [c] = this.queue.splice(at, 1);
          if (c) this.queue.unshift(c);
          continue;
        }
        break;
      }
      let written: boolean;
      try {
        written = await this.writeBatch(batch);
      } finally {
        this.queue.unshift(...kept); // ahead of a rejected batch too: notices lead
      }
      if (!written) break; // a rejected write leaves the batch at the head: stop, don't spin
    }
  }

  /**
   * I1 §5.1: writes the head raw entry as one user line, on its own, then sets the barrier and records
   * `operator_input`. A rejected write leaves it at the head. A process without `raw()` can't take it: it is dropped
   * with an error log rather than blocking the queue.
   */
  private async writeRaw(head: RawEntry): Promise<void> {
    if (!this.proc) return;
    this.queue.shift();
    if (!this.proc.raw) {
      this.d.log.error({ agent: this.agent.handle }, "the harness can't take raw input; dropped");
      this.publishQueue();
      return;
    }
    try {
      await this.proc.raw(head.text);
    } catch {
      this.queue.unshift(head);
      return;
    }
    this.rawInFlight = true;
    this.rawSelf = Boolean(head.self);
    this.writtenRaw.set(head.id, head.userId ?? "");
    if (this.writtenRaw.size > WRITTEN_RAW_KEPT) {
      const [oldest] = this.writtenRaw.keys();
      if (oldest !== undefined) this.writtenRaw.delete(oldest);
    }
    await this.append(null, {
      type: "operator_input",
      text: head.text,
      by: head.by,
      byKind: head.userId ? "human" : "agent",
      entryId: head.id,
      ...(head.clientMessageId ? { clientMessageId: head.clientMessageId } : {}),
    });
    this.publishQueue();
  }

  /** I2 §7.3: a `config_changed` row created after the running process's start stamp: only the next process reads it. */
  private forNextProcess(e: MessageEntry): boolean {
    return (
      e.row.kind === "system" &&
      e.row.notice === "config_changed" &&
      this.procStartedAt !== undefined &&
      e.row.createdAt.getTime() > this.procStartedAt.getTime()
    );
  }

  /** Re-reads every `scheduled` entry of `batch` in place; entries whose row is no longer pending are removed. */
  private async refreshScheduled(batch: MessageEntry[]): Promise<void> {
    for (let i = batch.length - 1; i >= 0; i--) {
      const e = batch[i];
      if (e?.row.kind !== "scheduled") continue;
      const fresh = await this.d.store.pendingJoined(e.row.id);
      if (fresh) e.row = fresh;
      else batch.splice(i, 1);
    }
  }

  /** A turn exists for this Chief of Staff, so its context has the greeting for good (set when a turn is seen). */
  private welcomeGiven = false;
  /** The process the greeting was written to: until a turn exists, a new process gets it again (a crash loses it). */
  private welcomedProc: unknown;

  /** The greeting to prepend to the batch about to be written: a Chief of Staff's first, before any turn. */
  private async welcomeFor(): Promise<{ id: string; ownerName: string; body: string } | undefined> {
    if (!this.agent.chiefOfStaff || this.welcomeGiven || this.welcomedProc === this.proc)
      return undefined;
    const w = await this.d.store.welcomeNotGivenYet(this.agent);
    if (w === "given") {
      this.welcomeGiven = true; // turns exist: stop asking
      return undefined;
    }
    return w && { id: `welcome-${this.agent.id}`, ...w };
  }

  /** False when the write was rejected (the batch is back at the head of the queue). */
  private async writeBatch(batch: MessageEntry[]): Promise<boolean> {
    const proc = this.proc;
    if (!proc) {
      this.queue.unshift(...batch);
      return false;
    }
    // S9 §8.2 rule 2: a scheduled entry may be stale (loaded by `init()`, or handed over behind a slow start): render the
    // row's current content, and drop one that is no longer pending (rejected by a termination).
    try {
      await this.refreshScheduled(batch);
    } catch (err) {
      this.queue.unshift(...batch);
      throw err;
    }
    if (!batch.length) return true;
    const ids = batch.map((m) => m.row.id);
    let envelopes: BrownieMessage[];
    let welcomeId: string | undefined;
    try {
      const welcome = await this.welcomeFor();
      // inside the try: a throw here must not lose the batch
      // Rendered for this agent (vis §5.1): a Chief of Staff it can't see reads as its owner label.
      const viewer = await this.d.store.viewerOfAgent(this.agent.id);
      envelopes = await toEnvelopes(batch, (t) => this.d.store.mentionLookup(t, viewer), welcome);
      welcomeId = welcome?.id;
      await proc.send(envelopes);
    } catch (err) {
      this.queue.unshift(...batch);
      await this.append(null, {
        type: "delivery_failed",
        messageIds: ids,
        reason: err instanceof Error ? err.message : "write failed",
      });
      this.publishQueue();
      return false;
    }
    const turnAtWrite = this.openTurnId;
    let dto: Awaited<ReturnType<EventStore["append"]>>;
    try {
      dto = await this.d.store.transaction(async (tx) => {
        const out = await this.d.store.append(
          this.agent.id,
          turnAtWrite ?? null,
          { type: "message_in", messages: envelopes },
          tx,
        );
        // Every write, before session_started too (S6 §11): the event that shows the rows to their recipient.
        await this.d.store.setDeliveredEventSeq(ids, out.seq, tx, this.agent.id);
        // S9 §8.2 rule 1: the row records exactly what was rendered (a replacement that landed since is coalesced).
        await this.d.store.writeBackScheduled(
          batch.filter((e) => e.row.kind === "scheduled").map((e) => e.row),
          tx,
        );
        if (this.sessionStarted) await this.d.store.markDelivered(ids, tx, this.agent.id);
        if (turnAtWrite) await this.d.store.setDeliveredTurn(ids, turnAtWrite, tx);
        return out;
      });
    } catch (err) {
      // Claude has the batch but nothing recorded it: keep the rows pending at the head (re-sent on the next start,
      // so it may be seen twice) and let the caller stop the process (spec §11).
      this.queue.unshift(...batch);
      throw err;
    }
    this.d.bus.publish(this.agent.id, {
      type: "session_event",
      agent: this.agentRef,
      event: dto,
    });
    if (welcomeId) this.welcomedProc = proc;
    this.lastActivityAt = Date.now();
    // Its own statement, after the batch's transaction committed: never inside it (S7 §10.2, the lock order of §5.7).
    this.persistActivity();
    if (this.attempting) this.attemptBatchWritten = true;
    if (!this.sessionStarted) this.inFlight.push(batch);
    const written = writtenBatch(batch, new Date().toISOString());
    if (!turnAtWrite) this.awaiting.push(written);
    else this.absorbed.push(written);
    this.publishQueue();
    this.chatChanged(sendersOf([written]));
    return true;
  }

  /** I1 §6.5: each of these humans' chat with this agent changed (never anyone else). */
  chatChanged(userIds: Iterable<string | null>): void {
    for (const u of new Set(userIds))
      if (u) this.d.bus.publishToUser(u, { type: "chat_changed", agent: this.agentRef });
  }
}

/**
 * `live.browser` (browser spec §4.1) from the manager's state and the setting: absent without a state, null for an
 * ended agent and with the setting off. The manager's `off` reads sleeping while the setting is on (a remove for the
 * setting off whose `settingOn` hasn't landed yet); unknown, it reads null.
 */
export function liveBrowser(
  state: BrowserState | undefined,
  o: { ended: boolean; on: boolean | undefined },
): { browser?: { state: Exclude<BrowserState, "off"> } | null } {
  if (state === undefined) return {};
  if (o.ended || o.on === false) return { browser: null };
  if (state === "off") return o.on ? { browser: { state: "sleeping" } } : { browser: null };
  return { browser: { state } };
}

/** Whether a config has the Browser setting on (browser spec §9): `browser.enabled` as written. */
function browserOn(doc: ConfigDoc): boolean {
  const b = (doc.yaml as { browser?: unknown }).browser;
  return !!b && typeof b === "object" && (b as { enabled?: unknown }).enabled === true;
}

/** Whether a config has the Docker inside setting on (T-11 §5): `docker.enabled` as written. */
function dockerSettingOn(doc: ConfigDoc): boolean {
  const d = (doc.yaml as { docker?: unknown }).docker;
  return !!d && typeof d === "object" && (d as { enabled?: unknown }).enabled === true;
}

/**
 * T-11 §6.7: the Docker inside state a start ends in. A local start ignores the setting: `local` while it is on, else
 * none. A Docker start is its mode, and an `on` container's probe says whether the engine is there and dockerd started.
 */
/** Two cleanups' results as one `cleanup` event (each runner's part kept); undefined when neither did anything. */
function merged(a: CleanupResult | undefined, b: StopResult): CleanupResult | undefined {
  return a || b ? { ...a, ...b } : undefined;
}

/**
 * Spec §8.2, runners spec §6.2: a runner that isn't sandboxed and is unavailable (This machine's Host with the operator
 * gate off) is shown as turned off, with its reason, loaded or not.
 */
export function runnerDisabled(
  runners: Pick<RunnerRegistry, "get" | "status"> | undefined,
  name: string | undefined,
): { runnerOff?: string } {
  const runner = name === undefined ? undefined : runners?.get(name);
  if (!runner || runner.isolation.capabilities.sandboxed) return {};
  const status = runners?.status(runner.name);
  return status?.state === "unavailable" ? { runnerOff: status.reason } : {};
}

function startDockerInside(
  sandboxed: boolean,
  o: {
    localSettingOn: boolean;
    mode?: DockerInsideMode;
    probe?: { engine: boolean; failed: boolean; unknown?: true };
  },
): DockerInsideState | null {
  if (!sandboxed) return o.localSettingOn ? "ignored" : null;
  switch (o.mode ?? "off") {
    case "off":
      return "off";
    case "unavailable:no_sysbox":
      return "no_sysbox";
    case "unavailable:unknown":
      return "unknown";
    case "on":
      // A daemon that couldn't be checked in time is unknown, never failed: only the entrypoint's marker says failed.
      if (!o.probe?.engine) return "no_engine";
      return o.probe.unknown ? "unknown" : o.probe.failed ? "failed" : "on";
  }
}

/**
 * T-11 ruling §3: the state of a Docker agent whose setting is on, from the host's Sysbox reading, before any start. The
 * start's own mapping (`startDockerInside`) gives the same states for the same reading.
 */
export function sysboxDockerInside(reading: SysboxSupport): DockerInsideState {
  return reading === "present" ? "on" : reading === "absent" ? "no_sysbox" : "unknown";
}

/** The fallback reasons of a Docker inside state (the ones the notice names); none for the rest. */
function dockerFallbackOf(
  s: DockerInsideState | null,
): "no_sysbox" | "unknown" | "no_engine" | "failed" | undefined {
  return s === "no_sysbox" || s === "unknown" || s === "no_engine" || s === "failed"
    ? s
    : undefined;
}

/** The driver's part of a pending fork: the point, without the context size the server keeps for compaction. */
function forkPointOf(from: ForkFrom | undefined): ForkPoint | undefined {
  if (!from) return undefined;
  if ("snapshotId" in from) return { snapshotId: from.snapshotId };
  if ("threadId" in from) return { threadId: from.threadId, lastTurnId: from.lastTurnId };
  return { sessionId: from.sessionId, messageId: from.messageId };
}
