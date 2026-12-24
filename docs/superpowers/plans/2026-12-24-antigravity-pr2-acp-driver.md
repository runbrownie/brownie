# Antigravity PR 2: the ACP driver — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A harness-neutral ACP v1 client and `HarnessDriver` (`packages/harness/src/acp/`), driven by an `AcpProfile`, tested against a generic fake ACP agent. No Antigravity code yet.

**Architecture:**
- The JSON-RPC client moves out of `codex/` to `src/jsonrpc.ts`, with an option to send the `"jsonrpc":"2.0"` member that ACP requires.
- `AcpProcess` implements `HarnessProcess`: the handshake, prompts with steering (`TurnBook`), cancel, compact, stop, permission answers and hooks.
- `mapper.ts` turns `session/update` into `HarnessEvent`s and `LiveEvent`s.
- Everything a harness decides is a field of `AcpProfile`.

**Tech Stack:** TypeScript, zod 4, vitest; ACP v1 (agentclientprotocol.com) as agy 1.6.4 speaks it (F§1-§3, §8).

**Spec:** `docs/superpowers/specs/2026-12-24-antigravity.md` §2, §4, §9, §10. Index and contracts: `docs/superpowers/plans/2026-12-24-antigravity.md`.

## Global Constraints

The index's Global Constraints apply in full. Branch `feat/agy-2-acp-driver`, based on `spec/antigravity-harness`. These are harness-package tests: no database. Run them with `pnpm vitest run packages/harness/src/acp/<file>.test.ts`.

## Review Focus

1. **Steering race:** a second message sent while the first prompt runs. The first prompt's `end_turn` must not end the Brownie turn; only the newest prompt's resolution does (F§2). Test in Task 3.
2. **A lost Stop hook:** a self-started turn must close on the next certain event (the next prompt, cancel, close, resume or exit), never on a timer and never stay open. Test in Task 3 (`closeAll`, `selfClosed`).
3. **A permission request that offers no `allow_once`** must be answered `{outcome: {outcome: "cancelled"}}`, never `allow_always`. Test in Task 5.
4. **A process that exits mid-prompt:** every pending `send` rejects with `ProcessNotRunningError`, `exited` is the last event, and no turn is left open. Test in Task 5.
5. **A child's tool call arriving before its parent's row is known** (unknown child id) must still show as a tool call (no `parentCallId`), not be dropped. Test in Task 4.

---

### Task 1: The shared JSON-RPC client

**Files:**
- Create: `packages/harness/src/jsonrpc.ts` (the body of `codex/rpc.ts`)
- Modify: `packages/harness/src/codex/rpc.ts` → `export * from "../jsonrpc.ts";` (the Codex imports stay as they are)
- Modify: `packages/harness/src/index.ts` (export `RpcClient`, `RpcError`, `RpcTimeoutError` from `./jsonrpc.ts`)
- Test: `packages/harness/src/jsonrpc.test.ts`

**Interfaces:**
- Produces: `new RpcClient(transport, log?, ctx?, opts?: { jsonrpc?: boolean; label?: string })`.
  - With `jsonrpc: true`, every written object (request, notification, answer) carries `"jsonrpc": "2.0"` first.
  - `label` replaces `"codex stdout"` in the debug log (default `"codex"`).

- [ ] **Step 1: Write the failing tests** (on `FakeTransport` from `packages/harness/testing/fake-transport.ts`):
  - `"with jsonrpc, a request carries jsonrpc 2.0"`;
  - `"with jsonrpc, a server request's answer carries jsonrpc 2.0"`;
  - `"without it, Codex's lines are unchanged"` (the exact written line `{"id":1,"method":"x","params":{}}`).
- [ ] **Step 2: Run** `pnpm vitest run packages/harness/src/jsonrpc.test.ts`. Expected: FAIL.
- [ ] **Step 3: Move the client and add the option.**
- [ ] **Step 4: Run** the new test plus `packages/harness/src/codex/process.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `refactor(harness): the JSON-RPC client is shared, with ACP's jsonrpc member`.

### Task 2: `AcpProfile`, wire types and `sessionMcpServers`

**Files:**
- Create: `packages/harness/src/acp/profile.ts`
- Create: `packages/harness/src/acp/wire.ts`: lenient zod parsers for `session/update` bodies and the prompt result. Unknown `sessionUpdate` kinds parse to `{ sessionUpdate: string }` and map to nothing.
- Modify: `packages/harness/src/types.ts`: `AgentRuntimeSpec` gains `sessionMcpServers?: AcpMcpServer[]`, "the MCP servers a harness takes per session (ACP); header and env values may hold `${VAR}`, expanded from `env` at send time".
- Test: `packages/harness/src/acp/wire.test.ts`

**Interfaces (the contract; copy exactly):**

```ts
export type AcpToolCall = {
  toolCallId: string; name?: string; kind?: string; title?: string;
  status?: "pending" | "in_progress" | "completed" | "failed";
  rawInput?: unknown; rawOutput?: unknown; content?: unknown[];
};
export type AcpMcpServer =
  | { name: string; command: string; args: string[]; env: { name: string; value: string }[] }
  | { type: "http"; name: string; url: string; headers: { name: string; value: string }[] };
export type AcpRefusal =
  | Extract<HarnessEvent, { type: "error" }>
  | Extract<HarnessEvent, { type: "rate_limited" }>;

/** A harness's background and Waiting rules. The generic default (`noTracker`) emits nothing and never holds a wait. */
export interface AcpTracker {
  /** Every tool_call / tool_call_update, after its own event; returns events to emit after it. */
  onTool(call: AcpToolCall, parentCallId: string | undefined): HarnessEvent[];
  /** A hook from `HarnessProcess.hook`. `ownStop`: the session's own agent stopped (a `Stop` whose `conversationId` is the root's, not a child's). */
  onHook(p: HarnessHookPayload): { events: HarnessEvent[]; ownStop: boolean };
  /** Whether open tasks hold agy's prompt open (shells, timers, subagents; not daemons), and the `waiting` event to emit after the turn ends (none for shells alone). */
  waitState(): { holds: boolean; event?: Extract<HarnessEvent, { type: "waiting" }> };
  /** What woke a self-started turn: "background_task" or "cron" (spec §4), from the last finished task; goes to `turn_end.originKind`. */
  wakeOrigin(): string | undefined;
  /** Cancel, close or exit: every open task and cron ends (`stopped`). */
  onStop(): HarnessEvent[];
  /** The subagent card key (`<invokeCallId>/<childConversationId>`, spec §5) a child conversation belongs to, once learned. */
  parentOf(childConversationId: string): string | undefined;
}

export interface AcpProfile {
  harness: HarnessId;
  /** Words in spawn errors: "Could not start Antigravity: …". */
  label: string;
  /** argv after the binary. */
  args(spec: AgentRuntimeSpec): string[];
  /** After `initialize`, before any session call (Antigravity: `authenticate` for an API key). */
  afterInitialize?(call: (method: string, params: unknown) => Promise<unknown>, spec: AgentRuntimeSpec): Promise<void>;
  /** `_meta` for session/new, resume and fork; undefined for none. */
  sessionMeta?(spec: AgentRuntimeSpec): Record<string, unknown> | undefined;
  /** The `_meta` that makes session/fork cut after `messageId`. */
  forkMeta(messageId: string): Record<string, unknown>;
  /** `[configId, value]` set after new, resume and fork, in order (model, then thought level). */
  configOptions(spec: AgentRuntimeSpec): [string, string][];
  /** A child's tool-call id → its conversation and local id; undefined for the session's own calls. */
  splitCallId(id: string): { child: string; local: string } | undefined;
  toolArgs(call: AcpToolCall): ToolArgs;
  /** The prompt's final assistant text → a refusal; `hadUsage` is whether the result carried usage. */
  classifyFinal(text: string, hadUsage: boolean): AcpRefusal | undefined;
  /** The turn's usage from a usage_update's `_meta` (Antigravity: `_meta.antigravity.turnUsage`). */
  usageMeta(u: { _meta?: unknown }): AcpUsage | undefined;
  /** A failed tool call's text → a denial (`permission_denied`), if it is one. */
  classifyToolFailure(text: string): { reasonType: string; reason: string } | undefined;
  /** A session call's JSON-RPC error → its `error` event (source `spawn` for new/fork, `resume` for resume). */
  classifyRpcError(err: RpcError, during: "new" | "resume" | "fork"): Extract<HarnessEvent, { type: "error" }>;
  /** A resume error worth one more `session/resume` in the same process before it counts (Antigravity: -32603). */
  retryResume?(err: RpcError): boolean;
  createTracker(): AcpTracker;
  /** The command list before `available_commands_update` arrives. */
  commands: Command[];
}
export type AcpUsage = { inputTokens: number; cachedReadTokens: number; cachedWriteTokens: number; outputTokens: number; thoughtTokens: number; model?: string };
export const noTracker: () => AcpTracker;
```

- [ ] **Step 1: Write the failing tests** for `wire.ts`. Feed the scrubbed F§1-§4 lines (copy 6 representative `session/update` lines from the TL's probe log `p1.jsonl` (path in your brief), re-scrubbed, into `packages/harness/src/acp/__fixtures__/updates.json`):
  - `"agent_message_chunk keeps messageId and text"`;
  - `"tool_call keeps toolCallId, name, status, rawInput"`;
  - `"usage_update reads used, size and _meta turnUsage"`;
  - `"an unknown sessionUpdate parses as unknown, not an error"`.
- [ ] **Step 2: Run** `pnpm vitest run packages/harness/src/acp/wire.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `profile.ts` (types plus `noTracker`), `wire.ts`, and the `types.ts` field.
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Commit** `feat(harness): the ACP profile contract and wire parsers`.

### Task 3: `TurnBook`, the turn state machine

Brownie's turn is not agy's prompt (spec §4): it ends when the agent stops and waits, even while agy's prompt stays open behind that wait.

**Files:**
- Create: `packages/harness/src/acp/turns.ts`
- Test: `packages/harness/src/acp/turns.test.ts`

**Interfaces:**
- Produces: `class TurnBook`, pure (no I/O, no timers). State: the open prompt ids (oldest first) and `turn: "none" | "user" | "self"`.
  - `prompt(id: number): { startsTurn: boolean; selfClosed: boolean }`: `selfClosed` when a self-started turn was open (the caller emits its `turn_end` first); `startsTurn` when the turn was `none` or `self`.
  - `resolved(id: number): "taken_over" | "ends_turn" | "nothing"`: `taken_over` when a newer prompt is open; `ends_turn` when it was the newest and a turn is open; else `nothing`.
  - `update(): { startsSelfTurn: boolean }`: true when `turn` was `none`.
  - `stopHook(holds: boolean): boolean`: the agent's own Stop. Ends a `self` turn always; ends a `user` turn only when a prompt is open and `holds` (the prompt stays open: Waiting). Returns whether a turn ended.
  - `closeAll(): boolean`: cancel, close, resume or exit; true when a turn was open.
  - `get turn()`, `get promptOpen(): boolean`.

- [ ] **Step 1: Write the failing tests** (one per row of spec §4's table):
  - `"the first prompt while idle starts a turn"`;
  - `"a second prompt while a turn runs is a steer, not a new turn"`;
  - `"a prompt while Waiting (no turn, prompt open) starts a turn"`;
  - `"the older prompt resolving while a newer is open is taken over"`;
  - `"the newest prompt resolving ends the turn"`;
  - `"the newest prompt resolving with no turn open is nothing"`;
  - `"own Stop with holding tasks ends the user turn and keeps the prompt open"`;
  - `"own Stop with nothing holding leaves the user turn to the prompt's answer"`;
  - `"an update with no turn open starts a self turn once"` (two updates → one start);
  - `"own Stop ends a self turn"`;
  - `"a prompt while a self turn is open closes it and starts a turn"` (`{ startsTurn: true, selfClosed: true }`);
  - `"closeAll ends whatever is open"`.
- [ ] **Step 2: Run** `pnpm vitest run packages/harness/src/acp/turns.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Commit** `feat(harness): ACP turn bookkeeping (steering, Waiting, self-started turns)`.

### Task 4: The mapper

**Files:**
- Create: `packages/harness/src/acp/mapper.ts`
- Test: `packages/harness/src/acp/mapper.test.ts`

**Interfaces:**
- Consumes: `AcpProfile`, `AcpTracker`, the wire types.
- Produces: `createAcpMapper(profile: AcpProfile, tracker: AcpTracker): AcpMapper` with:
  - `update(u: AcpUpdate, line: number): { events: HarnessEvent[]; live: LiveEventBody[] }`;
  - `flush(): HarnessEvent[]`: the open assistant text, at a prompt's resolution;
  - `lastMessageId(): string | undefined`;
  - `lastText(): string`: the turn's final assistant text, for `classifyFinal`;
  - `context(): { tokens: number; window: number } | undefined`;
  - `turnUsage(): AcpUsage | undefined`;
  - `commands(): Command[] | undefined`;
  - `resetTurn(): void`.
- Mapping rules:
  - `agent_message_chunk` text is joined per `messageId`. A new `messageId`, a tool call or `flush()` emits `assistant_text { text, itemKey: "<sessionId>:<messageId>" }`. Each chunk also emits a live `text_start` (first chunk) and `text_delta`.
  - `agent_thought_chunk` → live `thinking_start` / `thinking_stop` only (never persisted).
  - `tool_call` → `tool_call { callId: toolCallId, name, input: rawInput, args: profile.toolArgs(call), itemKey, parentCallId }`. `parentCallId` = `tracker.parentOf(split.child)` when `profile.splitCallId(id)` splits it; else none.
  - `tool_call_update` with `completed`/`failed` → `tool_result { callId, isError: status === "failed", text: content text joined, parentCallId }`. A `failed` whose text `classifyToolFailure` matches also emits `permission_denied { callId, toolName: name, reasonType, reason }`.
  - Every tool event then appends `tracker.onTool(call, parentCallId)`.
  - `plan` → `plan_updated { steps }` (ACP `entries[].content/status` → plan steps).
  - `usage_update` stores `used`/`size` and `_meta.antigravity.turnUsage` as the generic `turnUsage` via `profile.usageMeta(u)`.
  - `available_commands_update` stores the commands (`/name` + description).
  - `config_option_update`, `session_info_update`, `current_mode_update`, `user_message_chunk` → nothing.

- [ ] **Step 1: Write the failing tests:**
  - `"chunks of one message become one assistant_text at the next message"`;
  - `"a tool call flushes the open text first"`;
  - `"a child's call gets its parent's call id once the tracker knows it"`;
  - `"a child's call with no known parent is still a tool call"` (Review Focus 5);
  - `"a failed call with the profile's denial text adds permission_denied"`;
  - `"usage_update feeds context() and turnUsage()"`;
  - `"available_commands_update becomes the command list"`;
  - `"unknown updates map to nothing"`.
  - Use a small test profile in `packages/harness/src/acp/test-profile.ts` (`splitCallId` on `:`, a denial on the text `DENIED`).
- [ ] **Step 2: Run** `pnpm vitest run packages/harness/src/acp/mapper.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Commit** `feat(harness): ACP session/update mapper`.

### Task 5: `AcpProcess`, the driver and the generic fake

**Files:**
- Create: `packages/harness/src/acp/process.ts`, `packages/harness/src/acp/driver.ts`
- Create: `packages/harness/testing/fake-acp.mjs` and `packages/harness/testing/acp.ts` (`createFakeAcp(scenario): FakeAcp { bin, dir, log(): FakeAcpLogEntry[], cleanup() }`, modelled on `testing/codex.ts`)
- Modify: `packages/harness/testing/index.ts` and `packages/harness/src/index.ts` (exports)
- Test: `packages/harness/src/acp/process.test.ts`

**Interfaces:**
- Produces: `createAcpDriver(profile, { log }): HarnessDriver`.
  - `start` refuses a `ForkPoint` without `sessionId` ("<label> forks from a session, not …").
  - It spawns `opts.transport(spec, profile.args(spec))`.
- `AcpProcess` behaviour (each one is a test):
  - **Handshake:**
    - `initialize {protocolVersion: 1, clientCapabilities: {fs: {readTextFile: false, writeTextFile: false}, terminal: false}, clientInfo: {name: "brownie", version}}`, then `profile.afterInitialize`.
    - Then `session/fork` (with `profile.forkMeta(messageId)`), `session/resume`, or `session/new`, each with `{ cwd, mcpServers: expanded spec.sessionMcpServers, _meta: profile.sessionMeta(spec) }`.
    - Then each `session/set_config_option`, then `session_started { sessionId, model: spec.model ?? "", cwd, harness: profile.harness, harnessVersion: agentInfo.version }`.
    - A session-call `RpcError` → `profile.classifyRpcError`, except that a resume error for which `profile.retryResume?.(err)` is true is retried once first.
  - **send / raw:** renders envelopes (`renderEnvelopes`) and sends `session/prompt {sessionId, prompt: [{type: "text", text}]}`, resolving once written (not on the prompt's answer).
    - `TurnBook.prompt` decides `turn_started`, then `message_in` / `input_accepted` as Codex does.
    - On the answer: `mapper.flush()`, then the refusal check (`classifyFinal(lastText, !!result.usage)`). If it ends the turn: `usage { model, inputTokens, cachedInputTokens: cachedReadTokens, cacheWriteTokens: cachedWriteTokens, outputTokens, reasoningTokens: thoughtTokens, costUsd: null, durationMs }`, then `turn_end { isError, terminalReason: stopReason, cutId: lastMessageId, context: {tokens: used, window: size} }`.
  - **Self-started turn:** an update with `TurnBook.update().startsSelfTurn` emits `turn_started` before its events.
  - **hook(p):** `tracker.onHook` events first. Then, when `ownStop` and `TurnBook.stopHook(tracker.waitState().holds)`: emit `flush`, `usage` (the turn's so far, if any), `turn_end { isError: false, cutId, context, originKind: tracker.wakeOrigin() for a self turn }`, then `waitState().event` if any.
  - **Ending a turn** always emits `usage` then `turn_end` once; `mapper.resetTurn()` after.
  - **`control("interrupt")`** → notification `session/cancel {sessionId}`, then `tracker.onStop()` events. `"compact"` → a prompt with text `/compact`; at its end, emit `compacted { trigger: "manual", preTokens: used before, postTokens: used after }`. `"stop_task"` / `"clear"` throw.
  - **Server requests:**
    - `session/request_permission` → the option whose `kind === "allow_once"`, else `{outcome: {outcome: "cancelled"}}`.
    - Any elicitation or other request → `{outcome: {outcome: "cancelled"}}` for `session/elicitation`-like methods, else `RpcError(-32601)`.
  - **stop():** request `session/close` (2 s timeout, errors ignored), then `endInput`, the grace wait, terminate and the term wait (as `CodexProcess.doStop`).
  - **Exit:** `TurnBook.closeAll()` → `tracker.onStop()` events, then `exited`. Pending sends reject with `ProcessNotRunningError`.
  - `commands()` resolves with the mapper's list once `available_commands_update` came, else `undefined` after 5 s (the `HarnessProcess.commands` contract). There's no fixed fallback list: `profile.commands` feeds only the adapter's `preStartCommands`, which the menu shows before the first start (proxy review).
- `fake-acp.mjs` scenario (exported type `FakeAcpScenario`):
  - `{ newSession?, resume?, fork?, onPrompt: FakeAcpStep[][], afterTurn?: FakeAcpStep[], results?: unknown[] }`;
  - steps: `{update}`, `{request: {method, params}}`, `{sleep}`, `{hang: true}`, `{hook}` (POSTed to `FAKE_ACP_HOOK_URL` when set), `{exit}`;
  - `$SESSION` in a step becomes the session id.
  - A prompt arriving while one is open resolves the open one with `{stopReason: "end_turn"}` at once (F§2), and the open steps continue under the new prompt. `session/cancel` ends a hang and resolves the open prompt `{stopReason: "cancelled"}`.

- [ ] **Step 1: Write the failing tests** (fake-acp plus `localTransport`):
  - `"a turn: turn_started, assistant_text, usage, turn_end with cutId and context"`;
  - `"a steer: two sends, one turn_started, one turn_end, after the second answer"`;
  - `"a pushed update starts a self-started turn and the next send closes it"`;
  - `"own Stop with a test tracker holding: turn_end, then waiting, and the prompt stays open; a later update starts a self turn"`;
  - `"interrupt sends session/cancel and the turn ends cancelled"`;
  - `"a permission request is answered allow_once"`;
  - `"a request with no allow_once is answered cancelled"` (Review Focus 3);
  - `"resume sends session/resume with mcpServers and the profile's meta"`;
  - `"fork sends session/fork with forkMeta(messageId)"`;
  - `"a -32000 on session/new is the profile's error"`;
  - `"a resume error with retryResume is retried once, then classified"`;
  - `"exit mid-prompt rejects pending sends and ends with exited"` (Review Focus 4);
  - `"${VAR} in an MCP header or env value is expanded from env and never logged"` (assert the fake's logged params hold the expanded value, and the driver's `log` calls never contain it).
- [ ] **Step 2: Run** `pnpm vitest run packages/harness/src/acp/process.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `process.ts`, `driver.ts`, the fake and the helper.
- [ ] **Step 4: Run** every file under `packages/harness/src/acp/` plus `packages/harness/src/jsonrpc.test.ts`. Expected: PASS. Then `pnpm --filter @brownie/harness exec tsc --noEmit` and `pnpm biome check packages/harness`.
- [ ] **Step 5: Commit** `feat(harness): the ACP driver and a generic fake ACP agent`. Open the PR against `spec/antigravity-harness`.
