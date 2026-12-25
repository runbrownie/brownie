import type { HarnessEvent, HarnessHookPayload } from "@brownie/shared";
import type { LiveEventBody } from "../live.ts";

/**
 * Spec §5 and §5.1: Antigravity's subagent cards. Each `invoke_subagent` call (agy 1.6.4 takes one flat
 * `{Prompt, Role, TypeName}` per call) waits for its child; a child's `SessionStart` hook joins the call waiting for
 * one: exactly when only one call waits, else the oldest, and then every waiting call's card is uncertain (a plain
 * "Subagent": no Role, no type). The card is keyed `<invokeCallId>/<childConversationId>`, and the child's hooks give
 * its progress, its end and the tool rows ACP never shows.
 */

/** A child's tools whose calls never reach ACP (F§4, Google #2033): their rows come from the hooks. */
const HOOK_ONLY_TOOLS = new Set(["send_message"]);

type Entry = {
  invokeCallId: string;
  role?: string;
  typeName?: string;
  /** Two or more calls waited when a child joined: which child is whose isn't known, so the card shows no Role. */
  uncertain: boolean;
};

type Row = { id: string; name: string; error: boolean };

type Child = {
  id: string;
  /** Its `SessionStart` arrived: only then can it join a call. */
  begun: boolean;
  /** Held while a rival held child joined a call: whichever call it joins, its card shows no Role either. */
  uncertain: boolean;
  startedAt: number;
  toolUses: number;
  lastTool?: string;
  /** Rows seen before it was matched, replayed under its card. */
  rows: Row[];
  key?: string;
  description?: string;
  subagentType?: string;
  /** Its `Stop` (fullyIdle) came before it was matched. */
  outcome?: "completed" | "failed";
  /** No more events: finished, stopped or killed. */
  closed: boolean;
};

type Input = Record<string, unknown>;

const asInput = (raw: unknown): Input =>
  raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Input) : {};
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** `rawInput` → the call's one entry (the flat `{Prompt, Role, TypeName}`, F§4), or none before its input is known. */
function entryOf(callId: string, raw: unknown): Entry | undefined {
  const i = asInput(raw);
  const role = str(i.Role);
  if (str(i.Prompt) === undefined && role === undefined) return undefined;
  const typeName = str(i.TypeName);
  return {
    invokeCallId: callId,
    uncertain: false,
    ...(role === undefined ? {} : { role }),
    ...(typeName === undefined ? {} : { typeName }),
  };
}

export class AgySubagents {
  /** Every call still waiting for its child, oldest first. */
  private free: Entry[] = [];
  private readonly invokes = new Set<string>();
  private readonly children = new Map<string, Child>();
  /** Stopped (cancel, exit) and no turn since: a child that shows up now is a leftover and joins nothing. */
  private stopped = false;

  constructor(private readonly now: () => number) {}

  /** The card key a child's events go under, once matched. */
  parentOf(child: string): string | undefined {
    return this.children.get(child)?.key;
  }

  /**
   * Calls waiting for a child and running cards: the parent waits on them. A child held before its call (begun,
   * unmatched) doesn't hold on its own: after a cancel or stop a late `SessionStart` must not bring a Waiting back.
   */
  holds(): boolean {
    if (this.free.length > 0) return true;
    for (const c of this.children.values()) if (!c.closed && c.key) return true;
    return false;
  }

  /** An `invoke_subagent` call with its input: one entry, then held children join by the same rule. */
  invoke(callId: string, rawInput: unknown): HarnessEvent[] {
    if (this.invokes.has(callId)) return [];
    const entry = entryOf(callId, rawInput);
    if (!entry) return [];
    this.invokes.add(callId);
    this.free.push(entry);
    const held = [...this.children.values()]
      .filter((c) => c.begun && !c.key && !c.closed)
      .sort((a, b) => a.startedAt - b.startedAt);
    // Two held children for the calls now waiting: which is whose isn't known either, nor for the ones left held.
    const ambiguous = held.length > 1;
    if (ambiguous) for (const c of held) c.uncertain = true;
    const out: HarnessEvent[] = [];
    for (const c of held) {
      if (this.free.length === 0) break;
      out.push(...this.join(c, ambiguous));
    }
    return out;
  }

  /** The call failed: it will get no child. */
  invokeFailed(callId: string): void {
    this.free = this.free.filter((e) => e.invokeCallId !== callId);
  }

  /** `manage_subagents`: `kill` stops the named children, `kill_all` every child. */
  kill(action: unknown, ids: unknown): HarnessEvent[] {
    const out: HarnessEvent[] = [];
    if (action === "kill_all") {
      this.free = [];
      for (const c of this.children.values()) out.push(...this.close(c));
    } else if (action === "kill" && Array.isArray(ids)) {
      for (const id of ids) {
        const c = typeof id === "string" ? this.children.get(id) : undefined;
        if (c) out.push(...this.close(c));
      }
    }
    return out;
  }

  /** Cancel, close or exit: every card stops and nothing waits any more. */
  stopAll(): HarnessEvent[] {
    this.free = [];
    this.stopped = true;
    const out: HarnessEvent[] = [];
    for (const c of this.children.values()) out.push(...this.close(c));
    return out;
  }

  /** A turn starts: children from here on may join its calls. */
  turnStarted(): void {
    this.stopped = false;
  }

  /** Folds one hook. The root's own hooks only matter for `manage_subagents`. */
  hook(p: HarnessHookPayload): { events: HarnessEvent[]; live: LiveEventBody[] } {
    const events: HarnessEvent[] = [];
    const live: LiveEventBody[] = [];
    if (p.conversationId === p.rootConversationId) {
      if (p.hookEventName === "PostToolUse" && p.toolCall?.name === "manage_subagents" && !p.error)
        events.push(...this.kill(p.toolCall.args?.Action, p.toolCall.args?.ConversationIds));
      return { events, live };
    }
    let c = this.children.get(p.conversationId);
    if (!c) {
      c = {
        id: p.conversationId,
        begun: false,
        uncertain: false,
        startedAt: this.now(),
        toolUses: 0,
        rows: [],
        // After a stop, before the next turn: a late child of the stopped turn, never to join a later call.
        closed: this.stopped,
      };
      this.children.set(c.id, c);
    }
    if (c.closed) return { events, live };
    switch (p.hookEventName) {
      case "SessionStart": {
        if (c.begun) break;
        c.begun = true;
        c.startedAt = this.now();
        // No call yet (hooks race ACP): held until one arrives.
        if (this.free.length > 0) events.push(...this.join(c, false));
        break;
      }
      case "PostToolUse": {
        const name = p.toolCall?.name;
        if (!name) break;
        c.toolUses += 1;
        c.lastTool = name;
        const id = p.toolCall?.id;
        if (id && HOOK_ONLY_TOOLS.has(name)) c.rows.push({ id, name, error: p.error === true });
        if (c.key) {
          events.push(...this.flushRows(c));
          live.push(this.progress(c));
        }
        break;
      }
      case "Stop": {
        if (!p.fullyIdle) break;
        const failed =
          p.error === true || p.terminationReason === "error" || p.terminationReason === "failed";
        c.outcome = failed ? "failed" : "completed";
        if (c.key) events.push(...this.finish(c));
        break;
      }
      default:
        break;
    }
    return { events, live };
  }

  /**
   * Spec §5 (D27 revised): the child joins the oldest waiting call. With exactly one waiting (and no rival child) the
   * join is exact; with two or more (or two held children, now or when this one was held), every waiting call is
   * marked uncertain, the one joined now and the rest.
   */
  private join(c: Child, ambiguous: boolean): HarnessEvent[] {
    const entry = this.free[0];
    if (!entry) return [];
    if (ambiguous || c.uncertain || this.free.length > 1)
      for (const e of this.free) e.uncertain = true;
    return this.match(c, entry);
  }

  private match(c: Child, entry: Entry): HarnessEvent[] {
    this.free = this.free.filter((e) => e !== entry);
    c.key = `${entry.invokeCallId}/${c.id}`;
    // An uncertain card is a plain "Subagent": no Role, no type.
    if (!entry.uncertain) {
      if (entry.role !== undefined) c.description = entry.role;
      if (entry.typeName && entry.typeName !== "self") c.subagentType = entry.typeName;
    }
    const out: HarnessEvent[] = [
      {
        type: "background_task_started",
        taskId: c.key,
        callId: entry.invokeCallId,
        kind: "agent",
        // Said, not guessed from the absent Role and type: a certain `self` call with no Role has neither either.
        ...(entry.uncertain ? { uncertain: true as const } : {}),
        ...(c.description === undefined ? {} : { description: c.description }),
        ...(c.subagentType === undefined ? {} : { subagentType: c.subagentType }),
      },
    ];
    out.push(...this.flushRows(c));
    if (c.outcome) out.push(...this.finish(c));
    return out;
  }

  private flushRows(c: Child): HarnessEvent[] {
    const parentCallId = c.key;
    if (parentCallId === undefined) return [];
    const out: HarnessEvent[] = [];
    for (const r of c.rows.splice(0)) {
      const callId = `${c.id}:${r.id}`;
      out.push(
        { type: "tool_call", callId, name: r.name, input: {}, args: { op: "other" }, parentCallId },
        { type: "tool_result", callId, isError: r.error, text: "", parentCallId },
      );
    }
    return out;
  }

  private progress(c: Child): LiveEventBody {
    return {
      type: "subagent_progress",
      callId: c.key ?? "",
      description: c.description ?? "",
      subagentType: c.subagentType ?? "",
      toolUses: c.toolUses,
      durationMs: this.now() - c.startedAt,
      ...(c.lastTool === undefined ? {} : { lastTool: c.lastTool }),
    };
  }

  private finish(c: Child): HarnessEvent[] {
    if (c.closed || !c.key) return [];
    c.closed = true;
    return [
      {
        type: "background_task_finished",
        taskId: c.key,
        outcome: c.outcome ?? "completed",
        summary: "",
        usage: { toolUses: c.toolUses, tokens: 0, durationMs: this.now() - c.startedAt },
      },
    ];
  }

  /** Stops a child: its card ends `stopped`; one not yet matched just stops waiting. */
  private close(c: Child): HarnessEvent[] {
    if (c.closed) return [];
    c.closed = true;
    if (!c.key) return [];
    return [{ type: "background_task_finished", taskId: c.key, outcome: "stopped", summary: "" }];
  }
}
