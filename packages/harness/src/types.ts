import type {
  Command,
  Envelope,
  HarnessEvent,
  HarnessHookPayload,
  HarnessId,
  MessageKind,
} from "@brownie/shared";
import type { AcpMcpServer } from "./acp/profile.ts";
import type { LiveEvent } from "./live.ts";
import type { TransportFactory } from "./transport/types.ts";

export interface Mount {
  source: string;
  target: string;
  readOnly: boolean;
}

/** The launch options: the harness id and what only some harnesses read from the spec. */
export interface HarnessLaunch {
  id: HarnessId;
  permissionMode: "auto" | "bypass";
}

export interface AgentRuntimeSpec {
  agentId: string;
  ref: string;
  cwd: string;
  /** The complete child env. Nothing from process.env is merged in. */
  env: Record<string, string>;
  /** The harness executable, as the runner's transport runs it (its isolation maps it to its own path). */
  bin: string;
  model?: string;
  effort?: string;
  harness: HarnessLaunch;
  mounts: Mount[];
  /** The MCP servers a harness takes per session (ACP); header and env values may hold `${VAR}`, expanded from `env` at send time. */
  sessionMcpServers?: AcpMcpServer[];
}

export interface BrownieMessage {
  id: string;
  from: string;
  fromKind: "human" | "agent" | "system";
  kind: MessageKind;
  /** The recipients of a `kind: "message"`, as mentions; rendered as the envelope's `to`. */
  to?: string[];
  urgent: boolean;
  /** Already escaped by groupEnvelopes (single/merge); renderEnvelopes writes it as given. */
  body: string;
  taskKey?: string;
  taskTitle?: string;
  commentId?: string;
  scheduleKey?: string;
  by?: string;
  due?: string;
  firings?: number;
  late?: boolean;
  ids?: string[];
  about?: string;
  /** The raw, unescaped bodies (for the UI). */
  parts: Envelope["parts"];
  fact?: string;
  subject?: Envelope["subject"];
  /** UI-only: the report's event a fact came from; never rendered into the model's text. */
  subjectSeq?: number;
  /** UI-only: a `system` notice's kind (the reminder); never rendered into the model's text. */
  notice?: string;
  /** U3 §13.2: the sender's optimistic-row id, for the UI only; never rendered into the model's text. */
  clientMessageId?: string;
  /** U3 §13.5: the message's confirmed uploads, for the UI only; the model reads the body's `[attached: …]` lines. */
  attachments?: Envelope["attachments"];
  /** B3 §8.3: the archived session this was meant for, as a mention: the envelope's `for` and its body note. */
  redirectedFrom?: string;
}

export interface ExitInfo {
  code: number | null;
  signal: string | null;
  timedOut?: boolean;
}

export interface HarnessProcess {
  readonly pid: number | undefined;
  /** One user turn. Resolves on the write callback; rejects with ProcessNotRunningError or the write error. */
  send(messages: BrownieMessage[]): Promise<void>;
  control(cmd: "compact" | "clear" | "interrupt" | "stop_task", arg?: string): Promise<void>;
  /**
   * U3 §13.3: the command list from this process's `initialize`; undefined on an error or after 5 s. Never blocks a
   * send, and never enters the event log.
   */
  commands?(): Promise<Command[] | undefined>;
  /** The harness version `initialize` reported, once it answered. */
  readonly harnessVersion?: string | undefined;
  /** I1 §5.1: writes `text` as one user line, no envelope. The caller classifies and neutralises it. */
  raw?(text: string): Promise<void>;
  stop(opts?: { graceMs?: number; termWaitMs?: number }): Promise<ExitInfo>;
  /** Spec §5.1: a validated hook payload for this process (`POST /api/harness-hooks`); drivers without hooks leave it out. */
  hook?(payload: HarnessHookPayload): void;
  /** SIGKILL-equivalent, for a process that outlived stop(). */
  forceKill(): Promise<void>;
  /** Ends after `exited`. */
  events: AsyncIterable<HarnessEvent>;
  /** Partial-message events (U3 §11.1), never persisted. Drivers without streaming leave it out. */
  live?: AsyncIterable<LiveEvent>;
  /** The stdout line an event from `events` came from, for ordering against `live` (U3 §11.2). */
  lineOf?(event: object): number | undefined;
}

/**
 * Where a session's first harness session forks from (spec §7.5). Claude Code: the cut copy of the source session, written as
 * `<snapshotId>.jsonl` in the session's config dir (`--resume <snapshotId> --fork-session`). Codex: the source thread,
 * cut after the turn `lastTurnId` (`thread/fork`). ACP: the source session, cut after the message `messageId` (a turn_end's
 * `cutId`). The process's `session_started` carries the session's own harness session id.
 */
export type ForkPoint =
  | { snapshotId: string }
  | { threadId: string; lastTurnId: string }
  | { sessionId: string; messageId: string };
/**
 * A session's pending fork as the server holds it: the point, the source's context size at the cut (spec §7.7), and for
 * Claude the anchor (the snapshot's last entry), which the §7.5 step 5 check looks after in the session's own harness session,
 * and the agent the cut was taken from (`sourceId`), whose current session file the check compares with.
 * `contextWindow` is the source model's context window at the cut, when the session file names it (B3 Q91).
 */
export type ForkFrom = ForkPoint & {
  contextTokens: number;
  contextWindow?: number;
  anchor?: string;
  sourceId?: string;
};

export type HarnessStartOptions = {
  /** Where the harness process runs: the agent's runner hands it over (its isolation's transport into the workload). */
  transport: TransportFactory;
  resumeSessionId?: string;
  /** A session's first start; ignored by the caller once the agent has a harness session id of its own. */
  fork?: ForkPoint;
};

export interface HarnessDriver {
  start(spec: AgentRuntimeSpec, opts: HarnessStartOptions): HarnessProcess;
}

export class ProcessNotRunningError extends Error {
  constructor() {
    super("The agent process is not running");
    this.name = "ProcessNotRunningError";
  }
}
