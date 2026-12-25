import type { LiveEvent } from "@brownie/harness";
import type { LiveFrame, SubagentProgress } from "@brownie/shared";
import { CAP_BYTES, cut } from "./cap.ts";

/** A `live` frame without its envelope (U3 §11.3). */
export type LiveFrameBody = Omit<LiveFrame, "type" | "agent">;
type ToolInput = NonNullable<LiveFrame["toolInput"]>;

/** How often coalesced patches go out at most (U3 §11.2). */
export const LIVE_INTERVAL_MS = 50;

const enc = new TextEncoder();

interface Block {
  itemKey: string;
  text: string;
  /** UTF-8 bytes of `text`, for the cap. */
  bytes: number;
  capped: boolean;
  startLine: number;
  /** How much of `text` (UTF-16 code units) the published frames already carry. */
  sent: number;
  cappedSent: boolean;
}

/**
 * The runtime's in-memory live state for one agent (U3 §11.2): the text blocks not yet retired, the tool input being
 * written, the open thinking and the running subagents. Never persisted. `apply` takes the live events of the current
 * process; retirement (a persisted row) and the ends (`turn_end`, `exited`) come from the serial job queue, which can
 * lag behind the live loop, so stdout line numbers order the two: an end clears only what started on an earlier line,
 * and a late event from before an end or for a retired key is dropped.
 */
export class LiveState {
  private texts: Block[] = [];
  private toolInput: (ToolInput & { key: string; startLine: number }) | undefined;
  private thinking: { tokens: number; startLine: number } | undefined;
  private readonly subagents = new Map<string, SubagentProgress>();
  /** Keys retired by a persisted row in the open turn: their later deltas are dropped. */
  private readonly retiredKeys = new Set<string>();
  /** Subagents whose entry cleared: a late progress line must not bring one back. */
  private readonly finishedSubagents = new Set<string>();
  /** Events from lines before this are from a turn already ended. */
  private endedBefore = 0;
  private subagentsEndedBefore = 0;
  /** Keys retired by a `message_stop` with no persisted row; they go out with the next frame. */
  private pendingRetire: string[] = [];
  private toolDirty = false;
  private thinkingDirty = false;
  private subagentsDirty = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly publish: (body: LiveFrameBody) => void,
    private readonly intervalMs = LIVE_INTERVAL_MS,
    /** Called for each accepted `subagent_progress` line (the runtime's status depends on the counters). */
    private readonly onProgress?: (callId: string) => void,
  ) {}

  /** A running subagent's latest progress line, if it has one. */
  progressOf(callId: string): SubagentProgress | undefined {
    return this.subagents.get(callId);
  }

  apply(e: LiveEvent): void {
    if (e.type === "subagent_progress") {
      if (e.line < this.subagentsEndedBefore || this.finishedSubagents.has(e.callId)) return;
      const { type: _t, line: _l, ...p } = e;
      this.subagents.set(e.callId, { ...p, tokens: p.tokens ?? 0 });
      this.subagentsDirty = true;
      this.schedule(false);
      this.onProgress?.(e.callId);
      return;
    }
    if (e.line < this.endedBefore) return;
    switch (e.type) {
      case "text_start":
        if (!this.retiredKeys.has(e.itemKey)) this.block(e);
        return;
      case "text_delta": {
        if (this.retiredKeys.has(e.itemKey)) return;
        const b = this.block(e);
        if (b.capped) return;
        const first = b.text.length === 0;
        const bytes = enc.encode(e.text).length;
        if (b.bytes + bytes > CAP_BYTES) {
          b.text = cut(b.text + e.text);
          b.bytes = CAP_BYTES;
          b.capped = true;
        } else {
          b.text += e.text;
          b.bytes += bytes;
        }
        this.schedule(first);
        return;
      }
      case "tool_start": {
        const key = e.itemKey;
        if (this.retiredKeys.has(key)) return;
        this.toolInput = {
          callId: e.callId,
          op: e.op,
          name: e.name,
          bytes: 0,
          ...(e.target !== undefined ? { target: e.target } : {}),
          ...(e.create ? { create: true as const } : {}),
          key,
          startLine: e.line,
        };
        this.toolDirty = true;
        this.schedule(false);
        return;
      }
      case "tool_input": {
        const t = this.toolInput;
        if (!t || t.key !== e.itemKey) return;
        t.bytes = e.bytes;
        if (e.target !== undefined) t.target = e.target;
        this.toolDirty = true;
        this.schedule(false);
        return;
      }
      case "thinking_start": {
        const tokens = e.estimatedTokens ?? this.thinking?.tokens ?? 0;
        if (this.thinking?.tokens === tokens) return;
        this.thinking = { tokens, startLine: this.thinking?.startLine ?? e.line };
        this.thinkingDirty = true;
        this.schedule(false);
        return;
      }
      case "thinking_stop":
        if (!this.thinking) return;
        this.thinking = undefined;
        this.thinkingDirty = true;
        this.schedule(false);
        return;
      case "message_stop":
        this.stopMessage(e.itemKeyPrefix);
        return;
      default:
        return;
    }
  }

  /** A message ended without persisted rows for its items: whatever is live under its prefix is retired. */
  private stopMessage(prefix: string): void {
    const gone = this.texts.filter((b) => b.itemKey.startsWith(prefix));
    if (gone.length === 0 && !this.toolInput?.key.startsWith(prefix)) return;
    this.texts = this.texts.filter((b) => !b.itemKey.startsWith(prefix));
    for (const b of gone) {
      this.pendingRetire.push(b.itemKey);
      this.retiredKeys.add(b.itemKey);
    }
    if (this.toolInput?.key.startsWith(prefix)) {
      this.pendingRetire.push(this.toolInput.key);
      this.retiredKeys.add(this.toolInput.key);
      this.toolInput = undefined;
      this.toolDirty = true;
    }
    this.schedule(false);
  }

  /**
   * A persisted `assistant_text` or `tool_call` with this key reached the bus (U3 §11.2): its live block goes without a
   * frame (the client retires it on the same row), and later events for the key are dropped.
   */
  retire(key: string): void {
    this.retiredKeys.add(key);
    this.texts = this.texts.filter((b) => b.itemKey !== key);
    if (this.toolInput?.key === key) {
      this.toolInput = undefined;
      this.toolDirty = false;
    }
  }

  /**
   * `turn_end` or `exited` at stdout line `line` (U3 §11.2): clears the text blocks, tool input and thinking that
   * started on an earlier line, and the retired keys; `exited` also clears the subagents. Publishes a `reset` when
   * anything was or still is live. An unknown line (a process without line numbers) clears everything.
   */
  endBefore(line: number, opts: { subagents: boolean }): void {
    const before = (startLine: number) => startLine < line;
    const retire = this.texts.filter((b) => before(b.startLine)).map((b) => b.itemKey);
    let changed = retire.length > 0;
    this.texts = this.texts.filter((b) => !before(b.startLine));
    if (this.toolInput && before(this.toolInput.startLine)) {
      this.toolInput = undefined;
      changed = true;
    }
    if (this.thinking && before(this.thinking.startLine)) {
      this.thinking = undefined;
      changed = true;
    }
    this.retiredKeys.clear();
    if (Number.isFinite(line)) this.endedBefore = Math.max(this.endedBefore, line);
    if (opts.subagents) {
      if (this.subagents.size > 0) changed = true;
      this.subagents.clear();
      this.finishedSubagents.clear();
      if (Number.isFinite(line))
        this.subagentsEndedBefore = Math.max(this.subagentsEndedBefore, line);
    }
    if (!changed && this.isEmpty()) return;
    this.publishReset(retire);
  }

  /**
   * A call finished (its `background_task_finished`, or a non-async call's `tool_result`): a subagent's entry goes.
   * Only an Agent call (or one that had an entry) is remembered against late progress lines, so the set doesn't grow
   * with every tool call of a long-lived process.
   */
  finishSubagent(callId: string, opts: { agent: boolean }): void {
    const had = this.subagents.delete(callId);
    if (opts.agent || had) this.finishedSubagents.add(callId);
    if (had) this.publishReset([]);
  }

  /**
   * A new process: line numbers start again. Its predecessor's `exited` normally cleared the state already; a start
   * inside that exit's handling (a crash restart) clears it here, with a `reset` when anything was live.
   */
  newProcess(): void {
    this.endBefore(Number.POSITIVE_INFINITY, { subagents: true });
    this.endedBefore = 0;
    this.subagentsEndedBefore = 0;
  }

  /**
   * The state as a `reset` body for one subscriber (U3 §11.3): its catch-up and the answer to `live_snapshot`. Texts
   * hold only what the published frames carry (at most one window, 50ms, behind), so the next patch's `offset` is
   * exactly the snapshot's length; a block nothing was published for yet is left out (its first patch starts at 0).
   */
  snapshot(): LiveFrameBody {
    return this.state(false);
  }

  private state(full: boolean): LiveFrameBody {
    const texts: NonNullable<LiveFrameBody["texts"]> = [];
    for (const b of this.texts) {
      const length = full ? b.text.length : b.sent;
      if (!full && length === 0) continue;
      texts.push({
        itemKey: b.itemKey,
        offset: 0,
        append: b.text.slice(0, length),
        ...((full ? b.capped : b.cappedSent) ? { capped: true } : {}),
      });
    }
    return {
      reset: true,
      texts,
      toolInput: this.toolInput ? this.publicTool(this.toolInput) : null,
      thinking: this.thinking ? { tokens: this.thinking.tokens } : null,
      subagents: [...this.subagents.values()],
    };
  }

  /** What changed since the last published frame, as a patch; undefined when nothing did. */
  drainPatch(): LiveFrameBody | undefined {
    const body: LiveFrameBody = {};
    const texts: NonNullable<LiveFrameBody["texts"]> = [];
    for (const b of this.texts) {
      const capNews = b.capped && !b.cappedSent;
      if (b.text.length === b.sent && !capNews) continue;
      texts.push({
        itemKey: b.itemKey,
        offset: b.sent,
        append: b.text.slice(b.sent),
        ...(b.capped ? { capped: true } : {}),
      });
      b.sent = b.text.length;
      b.cappedSent = b.capped;
    }
    if (texts.length) body.texts = texts;
    if (this.toolDirty) body.toolInput = this.toolInput ? this.publicTool(this.toolInput) : null;
    if (this.thinkingDirty) body.thinking = this.thinking ? { tokens: this.thinking.tokens } : null;
    if (this.subagentsDirty) body.subagents = [...this.subagents.values()];
    if (this.pendingRetire.length) body.retire = this.pendingRetire.splice(0);
    this.toolDirty = this.thinkingDirty = this.subagentsDirty = false;
    return Object.keys(body).length ? body : undefined;
  }

  private block(e: { itemKey: string; line: number }): Block {
    const found = this.texts.find((b) => b.itemKey === e.itemKey);
    if (found) return found;
    const b: Block = {
      itemKey: e.itemKey,
      text: "",
      bytes: 0,
      capped: false,
      startLine: e.line,
      sent: 0,
      cappedSent: false,
    };
    this.texts.push(b);
    return b;
  }

  private publicTool(t: ToolInput & { key: string; startLine: number }): ToolInput {
    return {
      callId: t.callId,
      op: t.op,
      name: t.name,
      bytes: t.bytes,
      ...(t.target !== undefined ? { target: t.target } : {}),
      ...(t.create ? { create: true as const } : {}),
    };
  }

  private isEmpty(): boolean {
    return !this.texts.length && !this.toolInput && !this.thinking && !this.subagents.size;
  }

  /** A broadcast reset carries everything and brings every block's published length up to date. */
  private publishReset(retire: string[]): void {
    const body = this.state(true);
    const keys = [...this.pendingRetire.splice(0), ...retire];
    for (const b of this.texts) {
      b.sent = b.text.length;
      b.cappedSent = b.capped;
    }
    this.toolDirty = this.thinkingDirty = this.subagentsDirty = false;
    this.publish(keys.length ? { ...body, retire: keys } : body);
  }

  /** Leading edge for a block's first delta when the window is free; otherwise at most one patch per window. */
  private schedule(leading: boolean): void {
    if (this.timer) return;
    if (leading) this.flush();
    this.arm();
  }

  private arm(): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.flush()) this.arm(); // keep the window while frames are flowing
    }, this.intervalMs);
    this.timer.unref?.();
  }

  private flush(): boolean {
    const patch = this.drainPatch();
    if (patch) this.publish(patch);
    return patch !== undefined;
  }
}
