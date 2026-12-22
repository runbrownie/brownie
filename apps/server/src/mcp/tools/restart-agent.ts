import type { Db } from "@brownie/db";
import type { Actor } from "@brownie/shared";
import { actsAsHuman, restartAgentToolSchema } from "@brownie/shared";
import type { AgentRuntime } from "../../agents/agent-runtime.ts";
import type { ConfigResolver } from "../../agents/config-resolver.ts";
import {
  AgentArchivedError,
  AgentTerminatedError,
  RecoveryRefusedError,
} from "../../agents/errors.ts";
import type { EventStore } from "../../agents/event-store.ts";
import { restartChanges } from "../../agents/restart-changes.ts";
import type { AgentRuntimes } from "../../agents/runtimes.ts";
import type { OrgActionsPort } from "../../chief-of-staff/org-actions.ts";
import type { Router } from "../../messaging/router.ts";
import type { AgentRecord } from "../../principals/principal-store.ts";
import { resolveText, UnknownMentionsError } from "../../principals/principal-text.ts";
import type { Viewer } from "../../principals/viewer.ts";
import {
  callerOf,
  type McpServer,
  type ToolContext,
  type ToolRegistration,
  textResult,
  toolError,
} from "../server.ts";
import { recordRefusal } from "./org-errors.ts";

type RestartAgentDeps = {
  /** The persistent agent holding the token, as the registration built it. */
  caller: AgentRecord;
  /** The caller as the viewer of every lookup (vis §4.2), built once for this request. */
  viewer: Viewer;
  /** The caller as an actor, read at call time: whether it acts for its owner is decided from the fresh rows. */
  agentActor(id: string): Promise<Actor>;
  /** The target's row by name, read fresh (a runtime's row can be stale). */
  store: Pick<EventStore, "agentByArg" | "principalMention" | "agentMention">;
  runtimes: AgentRuntimes;
  resolver: Pick<ConfigResolver, "effective">;
  router: Pick<Router, "send">;
  /** Checks the note's mentions before anything restarts. */
  db: Db;
  /** Records an accepted restart (spec §6.2). */
  actions?: OrgActionsPort;
  /** Q90: a session whose fork failed (or is gone) forks again before its restart. */
  sessions?: RestartForkPort;
};

/** What `restart_agent` needs of the session service (Q90). */
export interface RestartForkPort {
  forkBeforeRestart(agentId: string, rt: AgentRuntime): Promise<void>;
}

/**
 * `restart_agent(target, note?, force?)` (I7 §9.1, §9.3), registered for PERSISTENT agents only. A direct report is
 * always reachable; for an agent acting for its owner (a Chief of Staff), any live agent. The call returns once
 * `restartNow` has decided; the note goes after it, as an ordinary message from the caller, so the target reads the
 * restart notice first.
 */
export function restartAgentTool(d: RestartAgentDeps): ToolRegistration {
  return {
    register(server: McpServer) {
      server.registerTool(
        "restart_agent",
        {
          description:
            "Restart a direct report: it recovers an errored one, or applies its new configuration now. It's refused when background work would be lost, unless you pass force: true. A note is delivered as a message from you.",
          inputSchema: restartAgentToolSchema,
        },
        async (args: { target: string; note?: string; force?: boolean }, tctx: ToolContext) => {
          if (callerOf(tctx) !== d.caller.id)
            throw new Error("restart_agent was built for another caller");
          const { result, err } = await restart(d, args);
          // Every tool error here is a refusal: recorded as one (spec §6.1), with the sentence the caller gets (an
          // unknown mention's says only that one was refused: `recordRefusal`).
          return "isError" in result
            ? recordRefusal(
                {
                  actor: { kind: "agent", id: d.caller.id },
                  tool: "restart_agent",
                  args,
                  actions: d.actions,
                },
                result,
                err,
              )
            : result;
        },
      );
    },
  };
}

/** The restart itself: a result, or a tool error for each refusal, with the error it came from when there is one. */
async function restart(
  d: RestartAgentDeps,
  args: { target: string; note?: string; force?: boolean },
): Promise<{
  result: ReturnType<typeof textResult> | ReturnType<typeof toolError>;
  err?: unknown;
}> {
  try {
    return { result: await restartOrRefuse(d, args) };
  } catch (err) {
    // An unknown ref, in the target or in the note: nothing happened, nothing was sent.
    if (err instanceof UnknownMentionsError) return { result: toolError(err.message), err };
    throw err;
  }
}

async function restartOrRefuse(
  d: RestartAgentDeps,
  args: { target: string; note?: string; force?: boolean },
): Promise<ReturnType<typeof textResult> | ReturnType<typeof toolError>> {
  const actor = await d.agentActor(d.caller.id);
  const anyAgent = actsAsHuman(actor);
  const found = await d.store.agentByArg(args.target, d.viewer);
  if (found.kind === "unknown_ref") throw new UnknownMentionsError([found.ref]);
  const row = found.kind === "agent" ? found.row : undefined;
  const label = `@${found.kind === "agent" ? found.handle : found.name}`;
  if (!row) {
    return toolError(
      anyAgent ? `No agent named ${label}.` : `${label} isn't one of your direct reports.`,
    );
  }
  if (row.id === d.caller.id)
    return toolError("Your config changes apply when you're idle; you can't restart yourself.");
  if (row.reportsTo !== d.caller.id && !anyAgent)
    return toolError(`${label} isn't one of your direct reports.`);
  if (row.archivedAt) return toolError(`${label} is archived and can't receive messages.`);
  if (row.terminatedAt) return toolError(`${label} was terminated and can't receive messages.`);

  // An unknown mention in the note refuses the call before the restart (it throws `UnknownMentionsError`).
  if (args.note !== undefined) await resolveText(d.db, args.note, "agent", d.viewer);
  const rt = await d.runtimes.load(row.id);
  if (!rt) throw new Error(`No runtime for ${label}`);
  const runnerOff = await d.runtimes.runnerTurnedOff(row.ref);
  // An errored report is restarted by starting a process at once, which would take the first batch before a
  // note sent afterwards. So its note goes first, as a pending message: the restart notice sorts ahead of it
  // and both reach the new process in one batch (AC 11). Only when the restart can be accepted, so a
  // refusal never leaves a note behind (a takeover refuses it: viewport spec §5.6).
  const noteFirst =
    args.note !== undefined &&
    !runnerOff &&
    !rt.takenOver() &&
    rt.live().status === "errored" &&
    rt.live().errorKind !== "resume_unrecoverable";
  try {
    // Q90: before the note, so a fork that fails again refuses the restart with nothing sent.
    await d.sessions?.forkBeforeRestart(row.id, rt);
    const early = noteFirst
      ? await sendNote(d, await d.store.agentMention(row.id), args.note as string)
      : undefined;
    const outcome = await rt.restartNow({
      by: await d.store.principalMention(d.caller.id),
      force: args.force ?? false,
      // Computed here, outside the runtime's job: the resolver reads the disk (I7 §9.2).
      changes: await restartChanges(d, row),
      // A runner turned off on this server is refused, as the human Restart is (I7 §9.2).
      runnerOff,
    });
    // Spec §6.2: the restart was accepted (a refusal throws above and records nothing here).
    await d.actions?.emit(actor, {
      verb: "agent_restarted",
      subjectKind: "agent",
      subject: row.ref,
    });
    // `send` reports a refusal or a failed wake in `results`; it doesn't throw. A lost instruction is
    // surfaced, so the caller doesn't believe it was delivered (the restart itself has happened).
    const sent = noteFirst
      ? early
      : args.note
        ? await sendNote(d, await d.store.agentMention(row.id), args.note)
        : undefined;
    const lost = sent?.lost;
    const warnings = [
      ...new Set([
        ...(found.kind === "agent" && found.warning ? [found.warning] : []),
        ...(sent?.warnings ?? []),
      ]),
    ];
    return textResult({
      target: await d.store.agentMention(row.id),
      status: outcome.status,
      ...(outcome.note ? { note: outcome.note } : {}),
      ...(lost ? { note_delivered: false, note_error: lost } : {}),
      ...(warnings.length ? { warnings } : {}),
    });
  } catch (e) {
    if (e instanceof RecoveryRefusedError) return toolError(e.message);
    if (e instanceof AgentArchivedError)
      return toolError(`${label} is archived and can't receive messages.`);
    if (e instanceof AgentTerminatedError)
      return toolError(`${label} was terminated and can't receive messages.`);
    throw e;
  }
}

/** Sends the caller's note: a path-free sentence when it wasn't accepted, and the mention warnings. */
async function sendNote(
  d: RestartAgentDeps,
  mention: string,
  note: string,
): Promise<{ lost?: string; warnings: string[] }> {
  const { results, warnings } = await d.router.send(
    { agentId: d.caller.id },
    [mention],
    note,
    false,
  );
  const r = results[0];
  if (!r) return { lost: `Your note to ${mention} wasn't delivered.`, warnings };
  if (r.status === "refused") return { lost: `Your note wasn't delivered: ${r.reason}`, warnings };
  if (r.status === "start_failed")
    return { lost: `Your note is queued, but ${mention} couldn't be started.`, warnings };
  return { warnings };
}
