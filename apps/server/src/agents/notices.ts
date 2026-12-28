import { quoteReported } from "@brownie/harness";
import {
  type AccessCapability,
  browserUnsupportedLine,
  capabilityName,
  type HandbackReason,
  runnerLabel,
  type UnsupportedReason,
} from "@brownie/shared";
import { agentBrowserNotice } from "../browser/agent-browser-check.ts";
import type { BrowserStartProblem } from "../browser/manager.ts";
import type { AgyCustomizationKind } from "../harnesses/types.ts";
import { inline } from "../messaging/inline.ts";
import { quoteDescription } from "../workspace/instructions.ts";

/** The fixed texts of every `@brownie` system message (spec §9.5). Every claim is literally true. */
export type NoticeType =
  | "crash"
  | "server_restarted"
  | "restart"
  | "restart_applied"
  | "restart_crons"
  | "config_continue"
  | "rate_limit_reset"
  | "crons_stopped"
  | "compact_continue"
  | "config_changed"
  | "report_config_changed"
  | "loop_held"
  | "turn_cut_off"
  | "viewport_tasks_stopped"
  | "viewport_handback"
  | "browser_tool_missing"
  | "browser_unsupported"
  | "browser_start_failed"
  // Secret blast radius §5.5: a start that left out MCP servers referencing a secret where it can't go.
  | "mcp_left_out"
  // Antigravity spec §3.1 (D38): a Docker start that removed customizations from the agent's home.
  | "home_scrubbed"
  | "handoff_expired"
  // T-11 §6.7: a start that fell back to running without Docker inside, once per change of state.
  | "docker_inside_unavailable"
  // T-12: a re-create onto a new default image of Brownie's, told once.
  | "image_updated"
  // Chief of Staff spec §9: a form request's Inbox item, and the requester's notices when it resolves. A withdrawal
  // (its requester archived or terminated) sends none: the requester is gone.
  | "form_requested"
  | "form_answered"
  | "form_declined"
  | "form_expired"
  // Spec §5.3: the requester's notice that a human approved its access request.
  | "access_approved"
  // Projects spec §7: how the requester's request to delete a project ended, other than as a form's can.
  | "deletion_approved"
  | "deletion_withdrawn"
  // Spec (end-of-loop reminder): the hint an agent gets before it goes idle when it did work and told no one, or owes an answer.
  | "reminder"
  // B3 §8.2: a restored session's first input, with how long it was archived.
  | "session_restored"
  // Projects spec §5: passive; one row per change to the reader's own project.
  | "project_changed"
  // B3 §8.1: a session ended after 24 hours idle, told to its parent. It wakes the parent like a message.
  | "session_idle_archived";

/**
 * Notices "Start a new session" keeps: a form request's outcome (Chief of Staff spec §9) is the requester's only copy of
 * the answer, so it holds in any session.
 */
export const SESSION_PROOF_NOTICES: readonly NoticeType[] = [
  "form_answered",
  "form_declined",
  "form_expired",
  "access_approved",
  "deletion_approved",
  "deletion_withdrawn",
];

/**
 * Task 15b (CTO spike, 2026-11-29): a resumed session doesn't continue a cut-off turn without new input, and a killed
 * tool may still have taken effect. The nudge after any stop that cut a turn short; fixed, never interpolated.
 */
export const TURN_CUT_OFF =
  "You were restarted mid-turn; your last turn was cut off. Before repeating any action, check whether it already took effect, then continue.";

/**
 * Task 15b: one fixed line in the restart's notice when an ambient task (never named in a notice) died with
 * the process, so the agent never believes a watch still runs. Non-ambient tasks are named by `tasksSentence`.
 */
export const TASKS_STOPPED =
  "Your background tasks stopped with the restart; start again any you still need.";

const STILL_ARCHIVED = " It's still archived. Restore it if it's still needed.";

/** I2 §7.3: the fixed first line of the `config_changed` notice; every following line is one change, as "- …". */
export const CONFIG_NOTICE_HEADER = "Your configuration changed:";

/**
 * I2 §7.3: the `config_changed` body, which `parseConfigNotice` reads back: the header, then each line once, sorted.
 * The lines are `describeChanges` output (secret-safe); a line break inside one is flattened so the body stays parseable.
 */
export function renderConfigNotice(
  lines: readonly string[],
  header: string = CONFIG_NOTICE_HEADER,
): string {
  const items = [...new Set(lines.map((l) => l.replace(/\s*\n\s*/g, " ").trim()))]
    .filter(Boolean)
    .sort();
  return [header, ...items.map((l) => `- ${l}`)].join("\n");
}

/** The change lines of a `config_changed` body (`renderConfigNotice`'s inverse); anything else in it is ignored. */
export function parseConfigNotice(body: string): string[] {
  return body.split("\n").flatMap((l) => (l.startsWith("- ") ? [l.slice(2)] : []));
}

const tasksSentence = (tasks: string[]) =>
  tasks.length
    ? [`These background tasks were stopped: ${tasks.map((t) => `\`${t}\``).join(", ")}.`]
    : [];
const cronsSentence = (crons: string[]) =>
  crons.length ? [`These crons were stopped: ${crons.join(", ")}.`] : [];

const ambientSentence = (ambient: boolean | undefined) => (ambient ? [TASKS_STOPPED] : []);
/** A restart notice's cut-off part: dropped when `turn_cut_off` says it (one nudge, not two). */
const checkSentence = (cutOff: boolean | undefined, ambient: boolean | undefined) =>
  cutOff
    ? []
    : [
        ...ambientSentence(ambient),
        "Check the state of that work and continue where you left off.",
      ];

const hhmm = (d: Date) =>
  `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

/** The self-started turns a takeover interrupted (D33): `cron` is the human schedule when the harness named it. */
type Skipped = { at: Date; cron?: string }[];

/** "3 days", "5 hours", "40 minutes": the largest whole unit, rounded down; under a minute reads "1 minute". */
function wholeDuration(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  const [n, unit] =
    minutes >= 24 * 60
      ? [Math.floor(minutes / (24 * 60)), "day"]
      : minutes >= 60
        ? [Math.floor(minutes / 60), "hour"]
        : [Math.max(1, minutes), "minute"];
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

/** Viewport spec §5.4 (D33): the skipped-turn sentence, shared by the hand-back and the `stop_failed` notices. */
function skippedSentence(skipped: Skipped): string[] {
  if (!skipped.length) return [];
  return [
    `Skipped while you were paused: ${skipped.map((s) => `${s.cron ?? "a self-started turn"} at ${hhmm(s.at)}`).join(", ")}. Catch up on anything you need.`,
  ];
}

/**
 * Viewport spec §5.4: the hand-back note as stored (`viewport_handback.note`) and quoted: one line, whitespace (newlines
 * too) collapsed, cut at 500 UTF-16 units, never inside a surrogate pair. Undefined when nothing is left.
 */
export function boundedHandbackNote(note: string | undefined): string | undefined {
  // The cut is on UTF-16 units: a high surrogate left alone at the end would make Postgres reject the jsonb.
  return (
    note
      ?.replace(/\s+/g, " ")
      .trim()
      .slice(0, 500)
      .replace(/[\uD800-\uDBFF]$/, "")
      .trimEnd() || undefined
  );
}

/**
 * A person's text quoted inside a notice (a decline note, a text answer): one line, whitespace (newlines too) collapsed
 * as `boundedHandbackNote` does, word for word otherwise. No cut: its own cap bounds it.
 */
export const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/**
 * The hand-back note inside Brownie's own voice: one bounded sentence (`boundedHandbackNote`), ended with "." unless
 * it ends in . ! or ?.
 */
function handbackNote(note: string | undefined): string | undefined {
  const text = boundedHandbackNote(note);
  if (!text) return undefined;
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

const REMINDER_TAIL =
  " If someone needs to know, tell them now with `send_message`: your manager, or whoever is waiting. If nothing is worth telling, end your turn without writing anything.";

/** "You", or for a session and a spawned agent the agent whose projects they share (projects spec §5). */
const projectAgent = (via: string | undefined) =>
  via ? `${via}, whose projects you share, was` : "You were";

/** The `by` of a notice is the requester's mention (`<@ref>`) or `@brownie` / `@scheduler`, written as the caller holds it. */
export const notices = {
  /**
   * Projects spec §5: passive. `folder` is the project's folder as the reader's runner shows it; `via`, set for a session
   * and a spawned agent, is the mention of the agent that was added. The description is quoted: information only.
   */
  projectAdded(i: {
    via?: string;
    name: string;
    by: string;
    folder: string;
    description: string;
  }): string {
    return [
      `${projectAgent(i.via)} added to the project ${inline(i.name)} by ${i.by}.`,
      `Its folder is ${i.folder}/.`,
      ...(i.description ? [quoteDescription(i.description, 300)] : []),
      "Put that project's files there.",
    ].join(" ");
  },
  /** As `projectAdded`. `host`: a Host runner, where "can't" wouldn't be true. */
  projectRemoved(i: {
    via?: string;
    name: string;
    by: string;
    folder: string;
    host: boolean;
  }): string {
    return [
      `${projectAgent(i.via)} removed from the project ${inline(i.name)} by ${i.by}.`,
      i.host ? `Don't open ${i.folder}/ any more.` : `You can't read or write ${i.folder}/ now.`,
      "What you wrote there stays.",
    ].join(" ");
  },
  /** As `projectRemoved`. The same words for an agent and those along with it. */
  projectArchived(i: { name: string; by: string; folder: string; host: boolean }): string {
    return [
      `The project ${inline(i.name)} was archived by ${i.by}.`,
      i.host
        ? `Don't open ${i.folder}/ while it's archived.`
        : `You can't read or write ${i.folder}/ now.`,
    ].join(" ");
  },
  projectRestored(i: { name: string; by: string; folder: string }): string {
    return `The project ${inline(i.name)} was restored by ${i.by}. You can read and write ${i.folder}/ again.`;
  },
  /** As `projectAdded`: a new name, a new description, or both in one note. `name` is the one it had. */
  projectChanged(i: {
    name: string;
    folder: string;
    newName?: string;
    newDescription?: string;
  }): string {
    const name = inline(i.newName ?? i.name);
    return [
      ...(i.newName === undefined
        ? []
        : [
            `The project ${inline(i.name)} is now called ${name}.`,
            `Its folder is still ${i.folder}/.`,
          ]),
      ...(i.newDescription === undefined
        ? []
        : [
            i.newDescription
              ? `The project ${name} has a new description: ${quoteDescription(i.newDescription, 300)}`
              : `The project ${name} no longer has a description.`,
          ]),
    ].join(" ");
  },
  /** Browser spec §6.1 (T19): passive; a local agent's host has no agent-browser, or another version. */
  browserToolMissing: agentBrowserNotice,
  /** Browser spec §10: passive; a browser start failed on the agent's proxy password (refused, or its secret missing). */
  browserStartFailed: (problem: BrowserStartProblem) =>
    `Your built-in browser couldn't start: ${
      problem === "proxy_password_refused"
        ? "its proxy password can't contain @, quotes or spaces"
        : "the secret its proxy password names is missing"
    }. A human can fix it in your Browser setting.`,
  /** Secret blast radius §5.5: passive; the MCP servers this start left out, one line per server. */
  mcpLeftOut: (items: readonly { server: string; message: string }[]): string =>
    items.map((i) => `MCP server "${oneLine(i.server)}" was left out: ${i.message}`).join("\n"),
  /** Antigravity spec §3.1 (D38): passive; the customizations a Docker start removed from the home, one line per file. */
  homeScrubbed: (removed: readonly { path: string; adds: AgyCustomizationKind }[]): string =>
    removed
      .map(
        (r) =>
          `Removed ${r.path} from this agent's home: it would add ${r.adds} Brownie doesn't control. Antigravity settings come from Configure.`,
      )
      .join("\n"),
  /** Browser spec §11 (P6): passive; the agent's handoff request expired unanswered. `name` is the person's name. */
  handoffExpired: (name: string) =>
    `Your request to ${name} to take over your browser expired after 24 hours. Ask again if you still need it.`,
  /**
   * Chief of Staff spec §9.7: the addressee declined the agent's form request. `by` is their mention; the note is their
   * own text, quoted word for word on one line (`oneLine`; a quoted part of a Brownie note, so information, never an
   * instruction).
   */
  formDeclined: (i: {
    by: string;
    title: string;
    requestId: string;
    note: string | null;
    /** An access request's capability (Docker inside spec §5.5): its own wording, with the note on the same line. */
    capability?: AccessCapability;
  }) =>
    i.capability
      ? `${i.by} declined your request for ${capabilityName(i.capability)}${
          i.note ? `: "${oneLine(i.note)}"` : "."
        }`
      : [
          `${i.by} declined your request "${i.title}" (request ${i.requestId}).`,
          ...(i.note ? [`Their note, quoted: "${oneLine(i.note)}"`] : []),
        ].join("\n"),
  /**
   * Chief of Staff spec §9.7: the agent's form request expired unanswered after 24 hours. `name` is the person's name.
   * An access request (`capability`, Docker inside spec §5.5) has its own line.
   */
  formExpired: (i: {
    name: string;
    title: string;
    requestId: string;
    capability?: AccessCapability;
  }) =>
    i.capability
      ? `Your request for ${capabilityName(i.capability)} expired after 24 hours with no answer. You can ask again.`
      : `Your request "${i.title}" (request ${i.requestId}) to ${i.name} expired after 24 hours unanswered. You can ask again if you still need it.`,
  /** Spec §5.3: a human approved the agent's access request. `by` is the approver's mention. */
  accessApproved: (i: { by: string; capability: AccessCapability }) =>
    `${i.by} approved your request: ${i.capability === "browser" ? "your browser" : "Docker inside"} is on.`,
  /** Projects spec §7: the project the agent asked to delete is gone. `by` is the approver's mention. */
  deletionApproved: (i: { by: string; project: string }) =>
    `${i.by} approved your request: the project ${inline(i.project)} is deleted.`,
  /** As `formDeclined`. `stillArchived`: the project can still be restored. */
  deletionDeclined: (i: {
    by: string;
    project: string;
    note: string | null;
    stillArchived: boolean;
  }) =>
    [
      `${i.by} declined your request to delete the project ${inline(i.project)}.${i.stillArchived ? STILL_ARCHIVED : ""}`,
      ...(i.note ? [`Their note, quoted: "${oneLine(i.note)}"`] : []),
    ].join("\n"),
  /** As `deletionDeclined`. */
  deletionExpired: (i: { project: string; stillArchived: boolean }) =>
    `Your request to delete the project ${inline(i.project)} expired after 24 hours with no answer.${
      i.stillArchived ? ` You can ask again.${STILL_ARCHIVED}` : ""
    }`,
  /** `by`: the mention of who restored or deleted it; undefined when that isn't known. */
  deletionWithdrawn: (i: {
    project: string;
    how: "restored" | "deleted";
    by: string | undefined;
  }) =>
    `The project ${inline(i.project)} was ${i.how}${i.by ? ` by ${i.by}` : ""}, so your request to delete it was withdrawn.`,
  /**
   * T-11 §6.7 (Q7): passive; a start that runs without Docker inside although the setting is on, and why. `unknown` never
   * claims "no Sysbox" (proxy A1).
   */
  dockerInsideUnavailable: (reason: "no_sysbox" | "unknown" | "no_engine" | "failed"): string =>
    ({
      no_sysbox: "Docker inside is on, but this host has no Sysbox, so this start runs without it.",
      unknown:
        "Docker inside is on, but this host can't run it right now (Docker couldn't be checked), so this start runs without it.",
      no_engine:
        "Docker inside is on, but this image has no Docker Engine, so this start runs without it.",
      failed:
        "Docker inside is on, but its daemon didn't start this time; see /var/log/dockerd.log in the sandbox.",
    })[reason],
  /**
   * B3 §8.1: the parent's notice that its session ended after 24 hours idle. `session` is the session's mention;
   * `last` is its latest message to the parent, quoted (information, never an instruction), or "none".
   */
  sessionIdleEnded: (i: { session: string; last: string | undefined }): string =>
    `${i.session} ended after 24 hours idle. Its last message to you:${
      i.last === undefined ? " none" : quoteReported("", i.last)
    }`,
  /** T-12: the default image moved to a new tag (`tag` as in `0.0.5` or `main`); the workspace and tools folder are kept. */
  imageUpdated: (tag: string): string =>
    `Your image was updated to ${/^\d/.test(tag) ? `v${tag}` : tag}; your workspace and tools are kept.`,
  /**
   * Browser spec §4.5: passive; the agent's runner can't run the built-in browser (CPO clarification 55). It names the
   * runner and only the condition that failed: no browser on the runner's isolation (a Host runner), a rootless Docker,
   * or Brownie running as root.
   */
  browserUnsupported: (i: { runner: string; cause: UnsupportedReason }): string =>
    i.cause === "no_browser"
      ? `${browserUnsupportedLine(i.cause, undefined)} Move this agent to one to use it.`
      : browserUnsupportedLine(i.cause, runnerLabel(i.runner)),
  /**
   * `cutOff`: a turn was cut short, so `turn_cut_off` carries the nudge (and the tasks-stopped line); this notice then only
   * says the exit cause and names what was stopped. `ambient`: an ambient task was live.
   */
  crash(i: {
    exit: { code: number | null; signal: string | null };
    tasks: string[];
    crons: string[];
    cutOff?: boolean;
    ambient?: boolean;
  }): string {
    const how = i.exit.signal
      ? ` (signal ${i.exit.signal})`
      : i.exit.code !== null
        ? ` (exit code ${i.exit.code})`
        : "";
    return [
      `Your previous process stopped unexpectedly${how}.`,
      ...tasksSentence(i.tasks),
      ...cronsSentence(i.crons),
      ...checkSentence(i.cutOff, i.ambient),
    ].join(" ");
  },
  /** `cutOff` and `ambient` as for `crash`. */
  serverRestarted(i: { tasks: string[]; cutOff?: boolean; ambient?: boolean }): string {
    return [
      "Brownie restarted while you were working.",
      ...tasksSentence(i.tasks),
      ...checkSentence(i.cutOff, i.ambient),
    ].join(" ");
  },
  restart(i: { by: string; tasks: string[]; crons: string[]; ambient?: boolean }): string {
    return [
      `Restarted by ${i.by} after an error.`,
      ...tasksSentence(i.tasks),
      ...cronsSentence(i.crons),
      ...ambientSentence(i.ambient),
    ].join(" ");
  },
  /** Task 15b: the nudge after a stop that cut a turn short, with the tasks-stopped line when an ambient task died. */
  turnCutOff(i: { ambient: boolean }): string {
    return [TURN_CUT_OFF, ...ambientSentence(i.ambient)].join(" ");
  },
  /**
   * I7 §9.2.1: the waking notice of a restart that applies config; `changes` empty or null names none. `cutOff`: the
   * restart cut a turn short, so `turn_cut_off` asks to continue (and carries the tasks-stopped line).
   */
  restartApplied(i: {
    by: string;
    changes: string[] | null;
    tasks: string[];
    crons: string[];
    cutOff?: boolean;
    ambient?: boolean;
  }): string {
    return [
      i.changes?.length
        ? `Restarted by ${i.by} to apply: ${i.changes.join(", ")}.`
        : `Restarted by ${i.by}.`,
      ...tasksSentence(i.tasks),
      ...cronsSentence(i.crons),
      ...(i.cutOff ? [] : [...ambientSentence(i.ambient), "Continue where you left off."]),
    ].join(" ");
  },
  /** An apply-restart that stopped crons or an ambient task (neither holds it). */
  restartCrons(i: { crons: string[]; ambient?: boolean }): string {
    return [
      "Your session was restarted to apply configuration changes.",
      ...(i.crons.length
        ? [...cronsSentence(i.crons), "Recreate them if you still need them."]
        : []),
      ...ambientSentence(i.ambient),
    ].join(" ");
  },
  /** I7 §9.5: the waking notice of a self-edit restart; `crons` empty when the crons_stopped notice already lists them. */
  configContinue(i: { crons: string[]; ambient?: boolean }): string {
    return [
      "Restarted to apply your config changes. Continue where you left off.",
      ...(i.crons.length
        ? [`These crons were stopped: ${i.crons.join("; ")}; recreate them if you still need them.`]
        : []),
      ...ambientSentence(i.ambient),
    ].join(" ");
  },
  /** S9 §10.3: a human stopped the agent's in-session crons; a passive notice (never wakes the agent by itself). `by` is a mention. */
  cronsStopped(i: { by: string; crons: string[] }): string {
    return `${i.by} stopped your crons: ${i.crons.join("; ")}. A human stopped them on purpose, so don't recreate them unless you are asked to.`;
  },
  /** I1 §7: an agent compacted itself. Fixed text: Claude's failure text is process output and is never quoted. */
  compactContinue(i: { failed: boolean }): string {
    return i.failed
      ? "Your /compact didn't run (see the Session). Continue where you left off."
      : "Your /compact finished. Continue where you left off.";
  },
  /** I2 §7.3: passive; one pending row accumulates every change (`EventStore.createNotice`'s merge mode). */
  configChanged: renderConfigNotice,
  /**
   * I7 §8.2: passive, to an agent's manager; one pending row per (manager, report) accumulates the lines, and the
   * header names the latest actor. `by` and `report` are mentions (`<@ref>`). The `config_changed` shape, so
   * `parseConfigNotice` reads it back.
   */
  reportConfigChanged(i: { by: string; report: string; lines: readonly string[] }): string {
    return renderConfigNotice(i.lines, `${i.by} changed ${i.report}'s configuration:`);
  },
  /**
   * Viewport spec §5.2 (D33): passive, after a Stop and take over that failed (`stop_failed`), fresh or upgraded, naming
   * the tasks that did stop and the self-started turns the takeover skipped (the hand-back notice's sentence). `name` is
   * the driver's display name. Sent only when there is one or the other; each is its own row (`EventStore.createNotice`).
   */
  viewportTasksStopped(i: { name: string; tasks: string[]; skipped: Skipped }): string {
    return [
      i.tasks.length
        ? `${i.name} stopped ${i.tasks.map((t) => `\`${t}\``).join(", ")} to take over your browser; the takeover didn't go ahead.`
        : `${i.name} started to take over your browser; the takeover didn't go ahead.`,
      ...skippedSentence(i.skipped),
    ].join(" ");
  },
  /**
   * Viewport spec §5.4 (D33): the waking notice of a hand-back, placed first in the queue. `driver` is the driver's
   * display name; `stopped`, what a Stop and take over stopped; `skipped`, the self-started turns interrupted during this
   * takeover (`cron` is its human schedule when the harness named it). No text for `agent_ended`: an archived or
   * terminated agent gets its own notices. `note` is the human's text, bounded by `handbackNote`.
   */
  viewportHandback(i: {
    driver: string;
    reason: Exclude<HandbackReason, "agent_ended">;
    note?: string;
    from: Date;
    to: Date;
    stopped: string[];
    skipped: Skipped;
  }): string {
    const note = handbackNote(i.note);
    const lead = {
      handed_back: note
        ? `${i.driver} finished at your browser: ${note}`
        : `${i.driver} finished at your browser.`,
      idle: `${i.driver}'s turn at your browser ended: no input for 10 minutes.`,
      disconnected: `${i.driver}'s turn at your browser ended: their connection dropped.`,
      server_restart: `${i.driver}'s turn at your browser ended: Brownie restarted.`,
      cancelled: `${i.driver} started to take over your browser and cancelled.`,
    }[i.reason];
    return [
      lead,
      `You were paused from ${hhmm(i.from)} to ${hhmm(i.to)}; anything that arrived meanwhile follows.`,
      ...skippedSentence(i.skipped),
      ...(i.stopped.length
        ? [...tasksSentence(i.stopped), `${i.driver} stopped them to take over your browser.`]
        : []),
    ].join(" ");
  },
  /**
   * End-of-loop reminder: passive, sent before the agent goes idle. `untold`: it did work and sent no message or comment
   * in the loop. `owed`: mentions of the senders still waiting for a reply, in first-delivered order. Neither: "".
   */
  reminderText(i: { untold: boolean; owed: string[] }): string {
    const n = i.owed.length;
    if (!i.untold && !n) return "";
    const list =
      n <= 2
        ? i.owed.join(" and ")
        : `${i.owed[0]}, ${i.owed[1]} and ${n - 2} ${n === 3 ? "other" : "others"}`;
    const verb = n === 1 ? "hasn't" : "haven't";
    const told = "you did work and told no one";
    const body = i.untold
      ? n
        ? `${told}, and ${list} ${verb} had a reply.`
        : `${told}.`
      : `${list} ${verb} had a reply.`;
    return `Before you go idle: ${body}${REMINDER_TAIL}`;
  },
  /** B3 §8.2: a restored session's first input; `archivedMs` is how long it was archived, in its largest whole unit. */
  sessionRestored(archivedMs: number): string {
    return `You were archived for ${wholeDuration(archivedMs)}. Files and tasks may have changed since: re-read the files before you decide.`;
  },
  /** `at` only when the reset time was exact. */
  rateLimitReset(i: { credential: string; at?: Date }): string {
    return `The rate limit on credential \`${i.credential}\` reset${i.at ? ` at ${hhmm(i.at)}` : ""}. Continue where you left off.`;
  },
};
