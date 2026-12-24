import { createHash } from "node:crypto";
import type { HarnessEvent, HarnessHookPayload } from "@brownie/shared";
import type { LiveEventBody } from "../live.ts";

/**
 * Spec §5 and §5.1: Antigravity's subagent cards. Each `invoke_subagent` entry (`Subagents[i]`) waits for its child;
 * a child's `SessionStart` hook claims one (by `promptHash`, else the oldest free entry). The card is keyed
 * `<invokeCallId>/<childConversationId>`, and the child's hooks give its progress, its end and the tool rows ACP never shows.
 */

/** A child's tools whose calls never reach ACP (F§4, Google #2033): their rows come from the hooks. */
const HOOK_ONLY_TOOLS = new Set(["send_message"]);

type Entry = {
  invokeCallId: string;
  role?: string;
  typeName?: string;
  promptHash?: string;
  /** The call had one entry: a child matched without its hash still shows the Role. */
  single: boolean;
};

type Row = { id: string; name: string; error: boolean };

type Child = {
  id: string;
  /** Its `SessionStart` arrived: only then can it claim an entry. */
  begun: boolean;
  promptHash?: string;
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

/** sha256(text)[:16], hex: what `bwn hook` forwards for a child's first prompt. */
export const agyPromptHash = (text: string): string =>
  createHash("sha256").update(text).digest("hex").slice(0, 16);

/** `rawInput` → its entries: `Subagents[]`, or the single flat `{Prompt, Role, TypeName}` seen live (F§4). */
function entriesOf(raw: unknown): { prompt?: string; role?: string; typeName?: string }[] {
  const i = asInput(raw);
  const list = Array.isArray(i.Subagents) ? i.Subagents.map(asInput) : [i];
  return list
    .map((e) => ({ prompt: str(e.Prompt), role: str(e.Role), typeName: str(e.TypeName) }))
    .filter((e) => e.prompt !== undefined || e.role !== undefined);
}

export class AgySubagents {
  /** Every entry still waiting for a child, oldest first. */
  private free: Entry[] = [];
  private readonly invokes = new Set<string>();
  private readonly children = new Map<string, Child>();

  constructor(private readonly now: () => number) {}

  /** The card key a child's events go under, once matched. */
  parentOf(child: string): string | undefined {
    return this.children.get(child)?.key;
  }

  /** Entries waiting for a child, held children and running cards: the parent waits on all of them. */
  holds(): boolean {
    if (this.free.length > 0) return true;
    for (const c of this.children.values()) if (!c.closed && (c.key || c.begun)) return true;
    return false;
  }

  /** An `invoke_subagent` call with its input: one entry per subagent, then held children are matched. */
  invoke(callId: string, rawInput: unknown): HarnessEvent[] {
    if (this.invokes.has(callId)) return [];
    const list = entriesOf(rawInput);
    if (list.length === 0) return [];
    this.invokes.add(callId);
    for (const e of list) {
      const entry: Entry = { invokeCallId: callId, single: list.length === 1 };
      if (e.role !== undefined) entry.role = e.role;
      if (e.typeName !== undefined) entry.typeName = e.typeName;
      if (e.prompt !== undefined) entry.promptHash = agyPromptHash(e.prompt);
      this.free.push(entry);
    }
    const held = [...this.children.values()].filter((c) => c.begun && !c.key && !c.closed);
    const out: HarnessEvent[] = [];
    // Live smoke (agy 1.6.4, D27): the child's lastUserInput hash did NOT equal the entry Prompt hash,
    // so the oldest-free-entry fallback below is the normal path; the hash match is kept for when it does.
    // Exact hashes first, so a hash-less child never takes an entry another child's hash names.
    for (const c of held) {
      const entry = this.free.find((e) => e.promptHash && e.promptHash === c.promptHash);
      if (entry) out.push(...this.match(c, entry, true));
    }
    for (const c of held) {
      const entry = c.key ? undefined : this.free[0];
      if (entry) out.push(...this.match(c, entry, false));
    }
    return out;
  }

  /** The call failed: its entries will get no child. */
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
    const out: HarnessEvent[] = [];
    for (const c of this.children.values()) out.push(...this.close(c));
    return out;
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
        startedAt: this.now(),
        toolUses: 0,
        rows: [],
        closed: false,
      };
      this.children.set(c.id, c);
    }
    if (c.closed) return { events, live };
    switch (p.hookEventName) {
      case "SessionStart": {
        if (c.begun) break;
        c.begun = true;
        c.startedAt = this.now();
        if (p.promptHash !== undefined) c.promptHash = p.promptHash;
        const byHash = this.free.find((e) => e.promptHash && e.promptHash === c.promptHash);
        const entry = byHash ?? this.free[0];
        // No call yet (hooks race ACP): held until one arrives.
        if (entry) events.push(...this.match(c, entry, byHash !== undefined));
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

  private match(c: Child, entry: Entry, byHash: boolean): HarnessEvent[] {
    this.free = this.free.filter((e) => e !== entry);
    c.key = `${entry.invokeCallId}/${c.id}`;
    // Spec §5: matched without its hash, the card shows the Role only when the call had one entry.
    if (entry.role !== undefined && (byHash || entry.single)) c.description = entry.role;
    if (entry.typeName && entry.typeName !== "self") c.subagentType = entry.typeName;
    const out: HarnessEvent[] = [
      {
        type: "background_task_started",
        taskId: c.key,
        callId: entry.invokeCallId,
        kind: "agent",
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
      tokens: 0,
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
