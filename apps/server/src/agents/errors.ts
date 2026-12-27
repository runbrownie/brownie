import { isStrictEnvDisplayName, type SignInKind, type TaskKind } from "@brownie/shared";
import { DRIVE_LINK_LEADS_OUT } from "../drive/client.ts";
import { ApiError } from "../errors.ts";

export type StartFix = "credentials" | "secrets" | "credential" | "runner" | "config";

export class AgentStartError extends Error {
  /** The message without its advice (what is wrong, not what to do): a spawned agent's variant ends differently. */
  readonly diagnosis: string;
  constructor(
    message: string,
    readonly fix?: StartFix,
    diagnosis?: string,
    /** Redacted, capped output that explains the failure (a failed command's); goes into the error event's `detail`. */
    readonly detail?: string,
  ) {
    super(message);
    this.name = "AgentStartError";
    this.diagnosis = diagnosis ?? message;
  }
}
/**
 * A start that would move the workspace while another of its processes runs there (runners spec §6.6: none may run).
 * Not a failure: the agent waits, neutral, with the move pending (`pendingMove`), and the next start moves it. `to` is
 * the label of the runner it moves to, `from` the label of the one its workload is on (null when that one isn't live).
 */
export class MovePendingError extends AgentStartError {
  constructor(
    readonly to: string,
    readonly from: string | null,
  ) {
    super(`Moves to ${to} once its other sessions stop.`);
    this.name = "MovePendingError";
  }
}
/**
 * A start that found its account file unusable (runners spec §10.3, T-23 spec §8): the sign-in of `kind` is lost.
 * Besides the start's error, the agent gets the same quiet notice row its stream adds when its harness loses the
 * sign-in, naming `credential`.
 */
export class SignInLostStartError extends AgentStartError {
  constructor(
    message: string,
    diagnosis: string,
    readonly credential: string,
    readonly kind: SignInKind = "chatgpt",
  ) {
    super(message, "credentials", diagnosis);
    this.name = "SignInLostStartError";
  }
}

/** A `secrets:` entry whose env name isn't plain enough to echo (spec §6): one constant for every failure kind. */
export const SECRET_ENTRY_INVALID = "A secret entry in this agent's config is invalid.";

/**
 * Spec §6: the start failure for one `secrets:` entry. It names the env var, and only when it passes the strict display
 * check (a hand edit can put a pasted token there); never the key or a value. A bad name's fix is the config.
 */
export function secretStartError(kind: "missing" | "undecryptable", env: string): AgentStartError {
  if (!isStrictEnvDisplayName(env)) return new AgentStartError(SECRET_ENTRY_INVALID, "config");
  return new AgentStartError(
    kind === "missing"
      ? `Secret for ${env} isn't set. Add it in Settings → Secrets.`
      : `Can't decrypt the secret for ${env}. Was BROWNIE_SECRET_KEY changed?`,
    "secrets",
  );
}

/**
 * S7 §8: a spawned agent can't be edited or configured, so a start error whose fix is one of those drops
 * the fix and its advice: the diagnosis ends with "Terminate it and spawn a new one." instead. A start refused
 * for a link in the agent's folder has no fix, and its advice names the agent ("it" would read as the link). Other
 * errors are returned unchanged.
 */
export function forSpawnedAgent(err: AgentStartError): AgentStartError {
  if (err.diagnosis === DRIVE_LINK_LEADS_OUT)
    return new AgentStartError(`${err.diagnosis} Terminate the agent and spawn a new one.`);
  if (err.fix !== "credential" && err.fix !== "config") return err;
  return new AgentStartError(`${err.diagnosis} Terminate it and spawn a new one.`);
}

export class AgentArchivedError extends Error {
  constructor(handle: string) {
    super(`@${handle} is archived. Restore it first.`);
    this.name = "AgentArchivedError";
  }
}
/** S7 §8: the agent was terminated; it is read-only forever (REST answers `409 agent_terminated`). */
export class AgentTerminatedError extends Error {
  constructor(handle: string) {
    super(`@${handle} was terminated and can't receive messages.`);
    this.name = "AgentTerminatedError";
  }
}

/**
 * Why Restart or Start a new session is refused (spec §9.7); the route answers 409 with the code. `taken_over`: a human
 * has the agent's browser (viewport spec §5.6).
 */
export type RecoveryRefusal =
  | "attempt_in_progress"
  | "starting"
  | "stopping"
  | "compacting"
  | "lost_work"
  | "resume_unrecoverable"
  | "runner_off"
  | "reset_not_allowed"
  | "taken_over"
  /** B2 Q90: a session's Restart forks again first, and that fork failed (the reason is the session's error). */
  | "fork_failed";

export class RecoveryRefusedError extends Error {
  constructor(
    readonly code: RecoveryRefusal,
    message: string,
    /** `lost_work`: what a forced restart would stop, so a caller can show it (I7 §9.2). */
    readonly data?: { tasks: string[]; crons: string[] },
  ) {
    super(message);
    this.name = "RecoveryRefusedError";
  }
}
export class NoOpenTurnError extends Error {
  constructor() {
    super("Nothing to interrupt");
    this.name = "NoOpenTurnError";
  }
}

/** U3 §6.1 (D5): a compaction is running, and the runtime never interrupts one; the route answers 409 `compacting`. */
export class CompactingError extends Error {
  readonly code = "compacting";
  constructor() {
    super("A compaction is running");
    this.name = "CompactingError";
  }
}

/** U3 §13.3: the agent's harness process can't write slash commands; the route answers 501 `commands_unsupported`. */
export class CommandsUnsupportedError extends Error {
  readonly code = "commands_unsupported";
  constructor() {
    super("This agent's harness can't run slash commands.");
    this.name = "CommandsUnsupportedError";
  }
}

/** I1 §7: an agent may have one command queued for itself at a time. */
export class SelfCommandPendingError extends Error {
  readonly code = "self_command_pending";
  constructor() {
    super("You already have a command queued for yourself.");
    this.name = "SelfCommandPendingError";
  }
}

/** Why a viewport takeover is refused (spec §5.2), checked in this order. */
export type TakeoverRefusal = "agent_ended" | "driver_present" | "background_work" | "stop_failed";

/** A live non-ambient background task a takeover refusal names. */
export type TakeoverBackgroundTask = { taskId: string; description: string; kind: TaskKind };

/** Spec §5.2: Take over refused. `background_work` lists the live non-ambient tasks a Stop and take over would stop. */
export class TakeoverRefusedError extends Error {
  constructor(
    readonly code: TakeoverRefusal,
    message: string,
    readonly background?: TakeoverBackgroundTask[],
  ) {
    super(message);
    this.name = "TakeoverRefusedError";
  }
}

/** An inbox cursor that doesn't decode to `created_at|id` (spec §11); the route answers 400. */
export class InvalidCursorError extends Error {
  constructor() {
    super("Invalid cursor");
    this.name = "InvalidCursorError";
  }
}

/** Why Stop crons is refused (S9 §10.3); both are `409`. */
export class StopCronsError extends ApiError {
  constructor(code: "no_crons" | "stopping", handle: string) {
    super(
      409,
      code,
      code === "no_crons"
        ? `@${handle} has no crons.`
        : `@${handle} is already stopping; its crons stop with it.`,
    );
    this.name = "StopCronsError";
  }
}

/** An agent actor asked for something only a human may do (spec §7.2): a 403 for REST, a tool error for MCP. */
export class OrgRefusedError extends ApiError {
  constructor(message: string) {
    super(403, "org_refused", message);
    this.name = "OrgRefusedError";
  }
}

/** A Chief of Staff's lock refusal: 409 for everyone, whoever asks (spec §3.2). */
export const chiefLocked = (message: string) => new ApiError(409, "chief_of_staff_locked", message);
