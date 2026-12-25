import {
  type AnyEvent,
  type Envelope,
  type FactCode,
  isFactEnvelope,
  type SessionEvent,
} from "@brownie/shared";
import { childrenOf } from "./display-passes";
import { sameWho } from "./who";

type Ev<T extends AnyEvent["type"]> = Extract<AnyEvent, { type: T }>;
export type ToolState = "running" | "done" | "failed" | "no_result";
/** A background task on its call row (U3 §9.5). "stopped": killed, or the process exited first.
 *  Primitives only, so the shallow stabilization compares it. */
export type BackgroundTask = {
  taskId: string;
  state: "running" | "finished" | "failed" | "stopped";
  summary?: string;
};
const taskState = (outcome: Ev<"background_task_finished">["outcome"]): BackgroundTask["state"] =>
  outcome === "completed" ? "finished" : outcome;
/** Where a subagent stands (U3 §12): "background" for an auto-backgrounded call until its
 *  `background_task_finished`; "stopped" when the process exited first, or, for a foreground call,
 *  when its turn ended with no result. */
export type SubagentState = "running" | "done" | "failed" | "background" | "stopped";

/** Calls that only launch one child (D37): the card follows the child's task, never "In background". */
const LAUNCHES_ONE_CHILD = new Set(["invoke_subagent"]);

/** A Brownie tool call shown as its own block or line, paired with its result by `callId`. */
type BrownieCall = {
  seq: number;
  at: string;
  call: Ev<"tool_call">;
  result?: Ev<"tool_result">;
  /** The call's turn is still open (no result yet means "Sending…"/"Spawning…", else no result). */
  turnOpen: boolean;
  /** A `permission_denied` for this call; it shows as the failure. */
  denial?: Ev<"permission_denied">;
  key: string;
};
export type Row =
  | {
      kind: "message";
      seq: number;
      at: string;
      message: Ev<"message_in">["messages"][number];
      key: string;
    }
  /** A report's fact (designer S1): a `system` envelope with a fact code, `about` the report. Identical
   *  consecutive facts about one report merge (`count`, `lastAt`); `at` is when it was delivered and
   *  `writtenAt` when Brownie wrote it. */
  | {
      kind: "report_fact";
      seq: number;
      at: string;
      about: string;
      fact: FactCode;
      body: string;
      writtenAt: string;
      /** The report's own session event the fact came from, when it has one (the menu's deep link). */
      subjectSeq?: number;
      count: number;
      lastAt: string;
      key: string;
    }
  | { kind: "peer"; seq: number; envelope: Envelope; key: string }
  | ({ kind: "outgoing" } & BrownieCall)
  /** `spawn_agent` (S7 UI design §4.1). */
  | ({ kind: "spawn" } & BrownieCall)
  /** `start_session` (B5, design §2.6). */
  | ({ kind: "session" } & BrownieCall)
  /** `terminate_agent` (S7 UI design §4.2). */
  | ({ kind: "terminate" } & BrownieCall)
  | {
      kind: "text";
      seq: number;
      /** When it was written: the speaker line's time. */
      at: string;
      text: string;
      key: string;
      /** Opens a speaker line (U3 §7.2): the first text of its turn, or the first after a message row
       *  in the same turn. Never on a subagent's children. */
      head: boolean;
      /** Cut at 64 KiB (U3 §11.2): the persisted row's `truncated.text`, or a live block's `capped`. */
      capped?: boolean;
      /** A streaming block from `state.live` (U3 §11.4), built by `Timeline`, never by `buildRows`: it
       *  shares its key (`t:<itemKey>`) with the persisted row that retires it. */
      live?: true;
    }
  | {
      kind: "tool";
      seq: number;
      /** When the call was made, and when its result arrived. */
      at: string;
      resultAt?: string;
      call: Ev<"tool_call">;
      result?: Ev<"tool_result">;
      truncated?: Record<string, number>;
      state: ToolState;
      /** A `permission_denied` for this call (UI design §4.4): it renders inside the call's row. */
      denial?: Ev<"permission_denied">;
      /** Its error result landed after someone asked the turn to stop: it was cut, not failed. */
      interrupted?: true;
      /** The background task this call started (U3 §9.5): its lines render on this row instead. */
      backgroundTask?: BackgroundTask;
      children: Row[];
      key: string;
    }
  /** An `subagent` call (U3 §12), rendered as a subagent card; its transcript is `children`. The
   *  persisted figures are flat primitives, so the shallow stabilization compares them. */
  | {
      kind: "subagent";
      seq: number;
      at: string;
      resultAt?: string;
      call: Ev<"tool_call">;
      result?: Ev<"tool_result">;
      truncated?: Record<string, number>;
      denial?: Ev<"permission_denied">;
      state: SubagentState;
      /** Auto-backgrounded (result detail `async`, or a background task it started): its state and
       *  result come only from `background_task_finished`, never the launch notice. */
      async: boolean;
      /** The finished background task's summary: an async subagent's result. */
      summary?: string;
      /** From the result's detail or `background_task_finished.usage`; absent when neither says. */
      toolUses?: number;
      tokens?: number;
      durationMs?: number;
      /**
       * A call that only launches one child (Antigravity's `invoke_subagent`, D37): its own result is the launch,
       * so its state, tool rows and figures follow that child's task, keyed `<callId>/<child>`. The harness reports
       * no subagent text and no tokens.
       */
      child?: {
        /** The child's task once it joined: its key is the `parentCallId` of the child's rows and progress. */
        taskId?: string;
        /** It joined while several calls were waiting (D27): which call is its own isn't known. */
        uncertain?: true;
      };
      children: Row[];
      key: string;
    }
  /** The 4th and later consecutive subagents (U3 §12, Q40), keyed by the 4th; its first child is a
   *  copy under the inner key. `running` counts running and backgrounded children. */
  | {
      kind: "subagent_overflow";
      seq: number;
      key: string;
      children: SubagentRow[];
      running: number;
    }
  | { kind: "orphan_result"; seq: number; result: Ev<"tool_result">; key: string }
  | { kind: "compaction"; seq: number; event: Ev<"compacted">; key: string }
  | {
      kind: "error";
      seq: number;
      at: string;
      event: Ev<"error">;
      key: string;
      /** Set by `mergeFailures` (U3 §7.6) on a row standing for adjacent identical failures: how
       *  many, when the last one was, and every seq it holds (the first is `seq`). */
      count?: number;
      lastAt?: string;
      seqs?: number[];
    }
  | { kind: "denied"; seq: number; event: Ev<"permission_denied">; key: string }
  /** Something the harness said that has no neutral event (§17.5): a quiet row. Identical consecutive
   *  notices (same `nativeType` and `text`) merge into the first's row: `count`, `lastAt`, `seqs`. */
  | {
      kind: "notice";
      seq: number;
      at: string;
      event: Ev<"notice">;
      key: string;
      count?: number;
      lastAt?: string;
      seqs?: number[];
    }
  /** The harness retrying after a failure: consecutive retries in a turn are one row, updated in
   *  place while they go on and settled once anything else follows. */
  | {
      kind: "retrying";
      seq: number;
      at: string;
      /** The newest retry's attempt, of at most `max`; `message` says why. */
      attempt: number;
      max?: number;
      message: string;
      /** How many retries the row holds, and when the last one was. */
      count: number;
      lastAt: string;
      /** A different event followed: the retrying is over. */
      settled: boolean;
      seqs: number[];
      key: string;
    }
  /** The agent is idle on purpose: asleep, or waiting for its subagents. */
  | {
      kind: "waiting";
      seq: number;
      at: string;
      reason: Ev<"waiting">["reason"];
      durationMs?: number;
      key: string;
    }
  /** The plan the agent keeps (`plan_updated`): the same checklist a plan call shows. */
  | { kind: "plan"; seq: number; at: string; steps: Ev<"plan_updated">["steps"]; key: string }
  /** A Brownie event's quiet line. */
  | { kind: "quiet"; seq: number; event: AnyEvent; key: string }
  /** Raw input a human sent (I1 §5.1, `operator_input`): `text` as typed, `by` `@handle`. `pending`
   *  marks the tail block of a send that has no row yet. */
  | {
      kind: "command";
      seq: number;
      at: string;
      by: string;
      fromKind: "human" | "agent";
      text: string;
      key: string;
      pending?: RawPending;
    }
  /** What a local command printed (`/context`, `/usage` and its aliases). */
  | { kind: "command_output"; seq: number; at: string; command: string; text: string; key: string }
  /** Two or more consecutive foldable calls (U3 §9.4), keyed by the first; its summary is flat
   *  primitives only, so the shallow stabilization compares it. */
  | {
      kind: "work_group";
      key: string;
      seq: number;
      /** The calls; the first is a copy under the inner key (`innerKey`). */
      children: ToolRow[];
      /** "read:6,ran:4": each tool family and its count, in order of first appearance. */
      verbsKey: string;
      callCount: number;
      /** The last call's result time minus the first call's time; absent while the last runs. */
      durationMs?: number;
      /** The newest row of an open turn: the header counts calls so far. */
      live: boolean;
    }
  /** "Worked 2m 13s · 14 tool calls · $0.42 est." after a finished turn (U3 §5.3). */
  | {
      kind: "turn_footer";
      seq: number;
      key: string;
      durationMs: number;
      /** Omitted when the turn's start isn't loaded (the count would understate). */
      toolCalls?: number;
      /** `null` when the harness reports no cost; the footer then shows `tokens`. */
      costUsd: number | null;
      /** Input plus output tokens of the turn. */
      tokens: number;
      /** A self-started turn: a background task finished, or a cron fired. */
      origin?: "task" | "cron";
    };

/** The open turn's rows, from the events after the newest `turn_started` (U3 §5.1). */
export type OpenTurnRows = { newestOpenTool?: ToolRow; openSubagents: SubagentRow[] };

// `rate_limited` renders nothing from S5 on: `rate_limit_paused` is the one line for that moment.
const HIDDEN = new Set([
  "session_started",
  "turn_started",
  "usage",
  "background_tasks",
  "rate_limited",
  "rate_limit_status",
  "input_accepted",
]);

/** Events with no line of their own in context (S5 UI design §3.3). */
function silent(e: AnyEvent, prev: Row | undefined): boolean {
  if (e.type === "container") return e.action === "started";
  if (e.type === "cleanup") return !e.container && !e.killedProcesses;
  // The session_reset row already says it started over; a spawned agent's first start is
  // the `spawned` line's.
  if (e.type === "process_started")
    return (
      e.reason === "reset" ||
      e.reason === "spawned" ||
      (prev?.kind === "quiet" && prev.event.type === "session_reset")
    );
  return false;
}

export function deliveryFailedIds(events: SessionEvent[]): Set<string> {
  const out = new Set<string>();
  for (const e of events)
    if (e.event.type === "delivery_failed") for (const id of e.event.messageIds) out.add(id);
  return out;
}

/** Seqs of errored `turn_end`s whose turn holds a `control{interrupt}` (UI design §4.1: "Turn interrupted"). */
export function interruptedTurnEnds(events: SessionEvent[]): Set<number> {
  const out = new Set<number>();
  let interrupted = false;
  for (const e of events) {
    if (e.event.type === "turn_started") interrupted = false;
    else if (e.event.type === "control" && e.event.cmd === "interrupt") interrupted = true;
    else if (e.event.type === "turn_end") {
      if (e.event.isError && interrupted) out.add(e.seq);
      interrupted = false;
    }
  }
  return out;
}

/** Turn ids that are over (turn_end seen), plus whether anything after a given seq ended all turns. */
function endedTurns(events: SessionEvent[]) {
  const ended = new Set<string>();
  let lastExitSeq = 0;
  let lastTurnStartSeq = 0;
  for (const e of events) {
    if (e.event.type === "turn_end" && e.turnId) ended.add(e.turnId);
    if (e.event.type === "exited") lastExitSeq = e.seq;
    if (e.event.type === "turn_started") lastTurnStartSeq = e.seq;
  }
  return { ended, lastExitSeq, lastTurnStartSeq };
}

/** The Brownie tool a call is, or undefined when it isn't a Brownie call. */
const brownieTool = (e: Ev<"tool_call">): string | undefined =>
  e.args.op === "mcp" && e.args.server === "brownie" ? e.args.tool : undefined;

const isStr = (v: unknown) => typeof v === "string";
/** The arguments of a Brownie block's call (`brownieKind` has checked their shape). */
export const brownieArgs = (e: Ev<"tool_call">): Record<string, unknown> | null =>
  e.args.op === "mcp" ? (e.args.arguments as Record<string, unknown> | null) : null;

/** A `send_message` call with a list of string recipients and a string `body` renders as an outgoing
 *  message; any other shape (a bare string `to` is one) falls back to the generic tool row (UI design §2.5). */
export function isSendMessageCall(e: Ev<"tool_call">): boolean {
  if (brownieTool(e) !== "send_message") return false;
  const i = brownieArgs(e);
  return (
    !!i &&
    Array.isArray(i.to) &&
    i.to.length > 0 &&
    i.to.every((t) => typeof t === "string") &&
    typeof i.body === "string"
  );
}

/** Speech: what a reader scrolled away from is waiting for (U3 §8.2): a message, an outgoing
 *  message, or the agent's text. */
export function isSpeechRow(row: Row): boolean {
  if (row.kind === "message") return !isReminder(row.message);
  return row.kind === "outgoing" || row.kind === "text";
}

/** The end-of-loop reminder: a Brownie notice, never speech. */
const isReminder = (m: Envelope): boolean => m.kind === "system" && m.notice === "reminder";

/** A Brownie notice (U3 §7.2): a quiet line, never a card. The one list, for the card rule and the
 *  message block alike, so a new notice kind can't become a card with a notice's body. */
export const isNoticeKind = (kind: string): boolean =>
  kind === "system" || kind === "task_assigned" || kind === "task_update";

const NOT_SPEECH = new Set(["peer_joined", "peer_left"]);

/** The top-level speech rows one event becomes: a windowed view counts events, not rows. */
export function speechCount(e: AnyEvent): number {
  if (e.type === "message_in")
    return e.messages.filter((m) => !NOT_SPEECH.has(m.kind) && !isFactEnvelope(m) && !isReminder(m))
      .length;
  if (e.type === "assistant_text") return e.parentCallId ? 0 : 1;
  if (e.type === "tool_call") return !e.parentCallId && isSendMessageCall(e) ? 1 : 0;
  return 0;
}

/** Which Brownie block a call renders as; any other shape falls back to the generic tool row
 *  (S6 UI design §2.5, S7 UI design §4.1-§4.2). */
function brownieKind(
  e: Ev<"tool_call">,
): "outgoing" | "spawn" | "terminate" | "session" | undefined {
  if (isSendMessageCall(e)) return "outgoing";
  const i = brownieArgs(e);
  if (!i) return undefined;
  const tool = brownieTool(e);
  if (tool === "spawn_agent" && isStr(i.profile) && isStr(i.description) && isStr(i.prompt))
    return "spawn";
  if (tool === "terminate_agent" && isStr(i.target)) return "terminate";
  if (tool === "start_session" && isStr(i.name) && isStr(i.brief)) return "session";
  return undefined;
}

export type ToolRow = Extract<Row, { kind: "tool" }>;
export type SubagentRow = Extract<Row, { kind: "subagent" }>;
/** Rows that hold a call's nested rows (a subagent's transcript) and pair with its result. */
type CallRow = ToolRow | SubagentRow;
type BrownieRow = Extract<Row, { kind: "outgoing" | "spawn" | "terminate" | "session" }>;

/** One row per envelope: a report's fact, a peer event or a message. A fact identical to the row before it
 *  (the same report and fact code, even from an earlier delivery: `prev`) merges into that row. */
function messageRows(se: SessionEvent, messages: Envelope[], prev: Row | undefined): Row[] {
  return messages.reduce<Row[]>((out, m, i) => {
    const key = `${se.seq}:${i}`;
    const last = out.at(-1) ?? prev;
    if (isFactEnvelope(m)) {
      const about = m.about ?? "";
      if (last?.kind === "report_fact" && last.fact === m.fact && sameWho(last.about, about)) {
        last.count++;
        last.lastAt = se.at;
      } else
        out.push({
          kind: "report_fact",
          seq: se.seq,
          at: se.at,
          about,
          fact: m.fact as FactCode,
          body: m.parts[0]?.body ?? m.body,
          writtenAt: m.parts[0]?.createdAt ?? se.at,
          ...(m.subjectSeq !== undefined ? { subjectSeq: m.subjectSeq } : {}),
          count: 1,
          lastAt: se.at,
          key,
        });
    } else if (m.kind === "peer_joined" || m.kind === "peer_left") {
      out.push({ kind: "peer", seq: se.seq, envelope: m, key });
    } else out.push({ kind: "message", seq: se.seq, at: se.at, message: m, key });
    return out;
  }, []);
}

/** The key a text block renders under (U3 §11.4): the live block and the persisted row that retires
 *  it share it, so React keeps the element (same DOM, selection and focus) at the handoff. */
export const textRowKey = (itemKey: string) => `t:${itemKey}`;

/** The key a raw send renders under (I1 §5): its "Sending" block, its queue item and the
 *  `operator_input` row share it, so one node lives from send to timeline. */
export const rawKey = (clientMessageIdOrEntryId: string) => `raw:${clientMessageIdOrEntryId}`;

/** A raw block that isn't a timeline row yet: sending (the POST is in flight) or queued behind the
 *  open turn. Its own Cancel is only on a queued block of yours. */
export interface RawPending {
  sending: boolean;
  onCancel?: () => void;
  error?: string;
}

export function buildRows(events: SessionEvent[]): {
  rows: Row[];
  open: OpenTurnRows | undefined;
  /** The next top-level text would open a speaker line: what a live block's `head` is (U3 §7.2). */
  textHead: boolean;
} {
  const { ended, lastExitSeq, lastTurnStartSeq } = endedTurns(events);
  const tools = new Map<string, CallRow>();
  // Running background tasks attached to their call rows, by task id (U3 §9.5).
  const tasks = new Map<string, CallRow>();
  let stopAsked = false;
  // Subagents running in the background (U3 §12): an exit before their finish stops them.
  const backgrounded = new Set<SubagentRow>();
  const outgoing = new Map<string, BrownieRow>();
  const top: Row[] = [];
  // The open retrying row and its turn: a retry in the same turn joins it; any other event settles it.
  let retrying: Extract<Row, { kind: "retrying" }> | undefined;
  let retryTurn: string | null | undefined;
  const place = (row: Row, parent?: string) => {
    const p = parent ? tools.get(parent) : undefined;
    (p ? p.children : top).push(row);
  };
  // The current turn's facts for its footer; `started` is false until its `turn_started` is loaded.
  let started = false;
  let calls = 0;
  let usage: Ev<"usage"> | undefined;
  let hasOpenStart = false;
  // The next top-level text heads a speaker line; `headTurn` is the turn of the last one placed.
  let headPending = true;
  let headTurn: string | null | undefined;
  // The newest turn id seen: the turn a live text block belongs to (for `textHead`).
  let lastTurn: string | null | undefined;
  for (const se of events) {
    const e = se.event;
    if (se.turnId !== null) lastTurn = se.turnId;
    if (e.type === "turn_started" || e.type === "turn_end") headPending = true;
    if (e.type === "turn_started") {
      started = true;
      hasOpenStart = true;
      calls = 0;
      usage = undefined;
    } else if (e.type === "tool_call") calls++;
    else if (e.type === "usage") usage = e;
    // A stop asked in this turn: an error result after it is the call being cut short.
    // The turn_end of that turn says the same as the "@x interrupted" row: one row, not two.
    const endsInterrupted = e.type === "turn_end" && e.isError && stopAsked;
    if (e.type === "turn_started" || e.type === "turn_end") stopAsked = false;
    else if (e.type === "control" && e.cmd === "interrupt") {
      stopAsked = true;
      // The cancel stops every child (D37): a launch whose child hasn't joined never will, and gets no event.
      for (const sub of backgrounded)
        if (sub.child && sub.child.taskId === undefined) {
          sub.state = "stopped";
          backgrounded.delete(sub);
        }
    }
    if (e.type === "exited") {
      // Background tasks die with the process: one with no finish by now stopped.
      for (const call of tasks.values())
        if (call.kind === "tool" && call.backgroundTask)
          call.backgroundTask = { ...call.backgroundTask, state: "stopped" };
      for (const sub of backgrounded) sub.state = "stopped";
      backgrounded.clear();
      tasks.clear();
    }
    if (HIDDEN.has(e.type) || silent(e, top.at(-1))) continue;
    if (retrying && e.type !== "retrying") {
      retrying.settled = true;
      retrying = undefined;
    }
    switch (e.type) {
      case "retrying": {
        if (retrying && se.turnId === retryTurn) {
          retrying.attempt = e.attempt;
          if (e.max !== undefined) retrying.max = e.max;
          else delete retrying.max;
          retrying.message = e.message;
          retrying.count++;
          retrying.lastAt = se.at;
          retrying.seqs.push(se.seq);
          break;
        }
        if (retrying) retrying.settled = true;
        retrying = {
          kind: "retrying",
          seq: se.seq,
          at: se.at,
          attempt: e.attempt,
          ...(e.max !== undefined ? { max: e.max } : {}),
          message: e.message,
          count: 1,
          lastAt: se.at,
          settled: false,
          seqs: [se.seq],
          key: `${se.seq}`,
        };
        retryTurn = se.turnId;
        top.push(retrying);
        break;
      }
      case "notice": {
        const prev = top.at(-1);
        if (
          prev?.kind === "notice" &&
          prev.event.nativeType === e.nativeType &&
          prev.event.text === e.text
        ) {
          prev.count = (prev.count ?? 1) + 1;
          prev.lastAt = se.at;
          prev.seqs = [...(prev.seqs ?? [prev.seq]), se.seq];
          break;
        }
        top.push({ kind: "notice", seq: se.seq, at: se.at, event: e, key: `${se.seq}` });
        break;
      }
      case "waiting":
        top.push({
          kind: "waiting",
          seq: se.seq,
          at: se.at,
          reason: e.reason,
          ...(e.durationMs !== undefined ? { durationMs: e.durationMs } : {}),
          key: `${se.seq}`,
        });
        break;
      case "plan_updated":
        top.push({ kind: "plan", seq: se.seq, at: se.at, steps: e.steps, key: `${se.seq}` });
        break;
      case "background_task_started": {
        const call = e.callId ? tools.get(e.callId) : undefined;
        if (!call) {
          top.push({ kind: "quiet", seq: se.seq, event: e, key: `${se.seq}` });
          break;
        }
        if (call.kind === "subagent" && call.child) {
          // The launched child joined (D37): its rows and progress come under its key; it runs until its task ends.
          call.child = {
            taskId: e.taskId,
            // D27: joined while several calls waited; the harness says so (a missing Role proves nothing).
            ...(e.uncertain ? { uncertain: true as const } : {}),
          };
          if (call.state !== "failed") call.state = "running";
          tools.set(e.taskId, call);
        } else if (call.kind === "subagent") {
          call.async = true;
          // "stopped" too: an ended turn marks its open calls stopped, but a backgrounded subagent
          // outlives its turn; only an exit with no finish (below, in event order) stops it (U3 §12).
          if (call.state === "running" || call.state === "done" || call.state === "stopped")
            call.state = "background";
          backgrounded.add(call);
        } else call.backgroundTask = { taskId: e.taskId, state: "running" };
        tasks.set(e.taskId, call);
        break;
      }
      case "background_task_finished": {
        const call = tasks.get(e.taskId);
        if (!call) {
          top.push({ kind: "quiet", seq: se.seq, event: e, key: `${se.seq}` });
          break;
        }
        if (call.kind === "subagent") {
          const st = taskState(e.outcome);
          call.state = st === "finished" ? "done" : st;
          call.summary = e.summary;
          if (e.usage) {
            call.toolUses = e.usage.toolUses;
            // A launched child's harness reports no tokens (its usage says 0): no token figure, never "0 tokens".
            if (!call.child) call.tokens = e.usage.tokens;
            call.durationMs = e.usage.durationMs;
          }
          backgrounded.delete(call);
        } else
          call.backgroundTask = {
            taskId: e.taskId,
            state: taskState(e.outcome),
            summary: e.summary,
          };
        tasks.delete(e.taskId);
        break;
      }
      case "message_in": {
        const rows = messageRows(se, e.messages, top.at(-1));
        if (rows.some((r) => r.kind === "message")) headPending = true;
        top.push(...rows);
        break;
      }
      case "assistant_text": {
        const nested = !!e.parentCallId;
        const head = !nested && (headPending || se.turnId !== headTurn);
        if (!nested) {
          headPending = false;
          headTurn = se.turnId;
        }
        const key = e.itemKey !== undefined ? textRowKey(e.itemKey) : `${se.seq}`;
        place(
          {
            kind: "text",
            seq: se.seq,
            at: se.at,
            text: e.text,
            key,
            head,
            ...(se.truncated?.text !== undefined ? { capped: true } : {}),
          },
          e.parentCallId,
        );
        break;
      }
      case "tool_call": {
        const turnOver =
          (se.turnId !== null && ended.has(se.turnId)) ||
          lastExitSeq > se.seq ||
          lastTurnStartSeq > se.seq;
        const kind = brownieKind(e);
        if (kind) {
          const out: BrownieRow = {
            kind,
            seq: se.seq,
            at: se.at,
            call: e,
            turnOpen: !turnOver,
            key: `${se.seq}`,
          };
          outgoing.set(e.callId, out);
          place(out, e.parentCallId);
          break;
        }
        if (e.args.op === "subagent") {
          const launch = LAUNCHES_ONE_CHILD.has(e.name);
          const sub: SubagentRow = {
            kind: "subagent",
            seq: se.seq,
            at: se.at,
            call: e,
            // A launch outlives its turn (Waiting on subagents): only its child's end or an exit ends it.
            state: turnOver && !launch ? "stopped" : "running",
            async: launch,
            children: [],
            key: `${se.seq}`,
            ...(launch ? { child: {} } : {}),
            ...(se.truncated ? { truncated: se.truncated } : {}),
          };
          if (launch) backgrounded.add(sub);
          tools.set(e.callId, sub);
          place(sub, e.parentCallId);
          break;
        }
        const row: ToolRow = {
          kind: "tool",
          seq: se.seq,
          at: se.at,
          call: e,
          state: turnOver ? "no_result" : "running",
          children: [],
          key: `${se.seq}`,
          ...(se.truncated ? { truncated: se.truncated } : {}),
        };
        tools.set(e.callId, row);
        place(row, e.parentCallId);
        break;
      }
      case "tool_result": {
        const sent = outgoing.get(e.callId);
        if (sent) {
          sent.result = e;
          break;
        }
        const call = tools.get(e.callId);
        if (!call) {
          place(
            { kind: "orphan_result", seq: se.seq, result: e, key: `${se.seq}` },
            e.parentCallId,
          );
          break;
        }
        call.result = e;
        call.resultAt = se.at;
        if (call.kind === "subagent" && call.child) {
          // Only the launch: a failed one gets no child, anything else waits for the child's task.
          if (e.isError) {
            call.state = "failed";
            backgrounded.delete(call);
          }
        } else if (call.kind === "subagent") {
          const detail = e.detail?.op === "subagent" ? e.detail : undefined;
          if (detail?.async || call.async) {
            // The launch notice: the card stays in the background until the task finishes.
            call.async = true;
            // Lifted from "stopped" too: the main turn ending never stops a backgrounded subagent.
            if (call.state === "running" || call.state === "stopped") call.state = "background";
            backgrounded.add(call);
          } else {
            call.state = e.isError ? "failed" : "done";
          }
          if (detail?.toolUses !== undefined) call.toolUses = detail.toolUses;
          if (detail?.tokens !== undefined) call.tokens = detail.tokens;
          if (detail?.durationMs !== undefined) call.durationMs = detail.durationMs;
        } else {
          call.state = e.isError ? "failed" : "done";
          if (e.isError && stopAsked) call.interrupted = true;
        }
        if (se.truncated)
          call.truncated = {
            ...call.truncated,
            ...Object.fromEntries(Object.entries(se.truncated).map(([k, v]) => [`result.${k}`, v])),
          };
        break;
      }
      case "compacted":
        top.push({ kind: "compaction", seq: se.seq, event: e, key: `${se.seq}` });
        break;
      case "error":
        top.push({ kind: "error", seq: se.seq, at: se.at, event: e, key: `${se.seq}` });
        break;
      case "permission_denied": {
        const sent = e.callId ? outgoing.get(e.callId) : undefined;
        if (sent) {
          sent.denial = e;
          break;
        }
        const call = e.callId ? tools.get(e.callId) : undefined;
        if (call) call.denial = e;
        else top.push({ kind: "denied", seq: se.seq, event: e, key: `${se.seq}` });
        break;
      }
      case "turn_end":
        if (e.isError) {
          if (!endsInterrupted)
            top.push({ kind: "quiet", seq: se.seq, event: e, key: `${se.seq}` });
        } else if (!e.command && usage) {
          top.push({
            kind: "turn_footer",
            seq: se.seq,
            key: `${se.seq}`,
            durationMs: usage.durationMs,
            ...(started ? { toolCalls: calls } : {}),
            costUsd: usage.costUsd,
            tokens: usage.inputTokens + usage.outputTokens,
            ...(e.originKind === "task-notification"
              ? { origin: "task" as const }
              : e.originKind === "cron"
                ? { origin: "cron" as const }
                : {}),
          });
        }
        started = false;
        calls = 0;
        usage = undefined;
        break;
      case "control":
        top.push({ kind: "quiet", seq: se.seq, event: e, key: `${se.seq}` });
        break;
      case "operator_input":
        top.push({
          kind: "command",
          seq: se.seq,
          at: se.at,
          by: e.by,
          fromKind: e.byKind,
          text: e.text,
          key: rawKey(e.clientMessageId ?? e.entryId),
        });
        break;
      case "command_output":
        top.push({
          kind: "command_output",
          seq: se.seq,
          at: se.at,
          command: e.command,
          text: e.text,
          key: `${se.seq}`,
        });
        break;
      default:
        top.push({ kind: "quiet", seq: se.seq, event: e, key: `${se.seq}` });
    }
  }
  // The persisted rule (`head` above) applied to the open turn, so a live block and the row that
  // retires it agree and no speaker line appears or goes at the handoff.
  const textHead = headPending || (lastTurn !== undefined && lastTurn !== headTurn);
  if (!hasOpenStart) return { rows: top, open: undefined, textHead };
  const open: OpenTurnRows = { openSubagents: [] };
  // A joined launch card is stored under its call id and its task id: scan each row once.
  for (const row of new Set(tools.values())) {
    if (row.seq <= lastTurnStartSeq || row.state !== "running") continue;
    if (row.kind === "subagent") open.openSubagents.push(row);
    else if (!open.newestOpenTool || row.seq > open.newestOpenTool.seq) open.newestOpenTool = row;
  }
  return { rows: top, open, textHead };
}

/** `open` rebuilt over the stabilized rows (by key), and the previous object when nothing changed, so
 *  the activity line sees the same `ToolRow`s the timeline renders (U3 §5.1). */
export function stabilizeOpen(
  prev: OpenTurnRows | undefined,
  open: OpenTurnRows | undefined,
  rows: readonly Row[],
): OpenTurnRows | undefined {
  if (!open) return undefined;
  const byKey = new Map<string, CallRow>();
  const walk = (list: readonly Row[]) => {
    for (const r of list) {
      if (r.kind === "tool" || r.kind === "subagent") byKey.set(r.key, r);
      walk(childrenOf(r));
    }
  };
  walk(rows);
  const pick = <R extends CallRow>(r: R) => (byKey.get(r.key) as R | undefined) ?? r;
  const next: OpenTurnRows = {
    ...(open.newestOpenTool ? { newestOpenTool: pick(open.newestOpenTool) } : {}),
    openSubagents: open.openSubagents.map(pick),
  };
  if (
    prev &&
    prev.newestOpenTool === next.newestOpenTool &&
    prev.openSubagents.length === next.openSubagents.length &&
    prev.openSubagents.every((r, i) => r === next.openSubagents[i])
  )
    return prev;
  return next;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && Object.getPrototypeOf(v) === Object.prototype;

/** Event objects are compared by identity (immutable, kept in the map); arrays element by element; plain
 *  objects (a tool's `truncated`) shallowly. */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((x, i) => x === b[i]);
  if (isPlainObject(a) && isPlainObject(b) && !("type" in a)) {
    const ka = Object.keys(a);
    return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
  }
  return false;
}

/** Children first (spec §9.3): a row with children (`childrenOf`, U3 §7.7) whose own fields change
 *  later is a new object, but it still carries its stabilized children, so unchanged child rows keep
 *  their identity. A seq repeated within one batch is inserted once upstream (Task 29), so keys are
 *  unique here. */
function stabilizeRow(old: Row, row: Row): Row {
  if (old === row) return old;
  if (old.kind !== row.kind) return row;
  let base = row;
  // `childrenOf` alone says which rows have children: a kind it doesn't list is a leaf here too.
  const kids = childrenOf(row);
  if (kids.length > 0) {
    const children = stabilizeRows(childrenOf(old), kids);
    if (children !== kids) base = { ...row, children } as Row;
  }
  const o = old as Record<string, unknown>;
  const r = base as Record<string, unknown>;
  const keys = Object.keys(r);
  if (keys.length !== Object.keys(o).length) return base;
  for (const k of keys) if (!sameValue(o[k], r[k])) return base;
  return old;
}

/** Reuses the previous row object for every unchanged row, so memoized rows skip rendering (spec §9.3). */
export function stabilizeRows(prev: readonly Row[], next: readonly Row[]): Row[] {
  if (prev.length === 0) return (next.length === 0 ? prev : next) as Row[];
  const byKey = new Map(prev.map((r) => [r.key, r]));
  let same = prev.length === next.length;
  const out = next.map((row, i) => {
    const old = byKey.get(row.key);
    const s = old ? stabilizeRow(old, row) : row;
    if (s !== prev[i]) same = false;
    return s;
  });
  return same ? (prev as Row[]) : out;
}

/** The previous set when the contents are equal, so consumers comparing by identity skip work. */
export function stableSet<T>(
  prev: ReadonlySet<T> | undefined,
  next: ReadonlySet<T>,
): ReadonlySet<T> {
  if (prev && prev.size === next.size) {
    for (const x of next) if (!prev.has(x)) return next;
    return prev;
  }
  return next;
}
