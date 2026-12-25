# Antigravity PR 3: the Antigravity profile and fake `agy acp` — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `createAgyDriver`: PR 2's ACP driver with everything agy-specific plugged in, plus a fake `agy acp` with the 18 scenarios from spec §13. Then one live smoke on the host agy.
- Agy-specific: args and env, the refusal classifier, tool names → `ToolArgs`, and the Waiting and subagent tracker fed by tool calls and hooks.

**Architecture:** `packages/harness/src/antigravity/` holds one file per concern; each is a pure function or a small class behind `AcpProfile` / `AcpTracker`.
- The fake reuses PR 2's `fake-acp.mjs` engine and adds agy's handshake results, its id shapes and its hook POSTs.
- Its fixtures come from the scrubbed probe logs.

**Tech Stack:** TypeScript, vitest, `croner` 11.0.0 (already pinned in `@brownie/shared`; add the same pin to `@brownie/harness`) for `nextFireAt`.

**Spec:** `docs/superpowers/specs/2026-12-24-antigravity.md` §3, §5, §5.1, §6, §7 (denials), §10, §13. Findings F§1-§10. Index: `docs/superpowers/plans/2026-12-24-antigravity.md`.

## Global Constraints

The index's Global Constraints apply in full. Branch `feat/agy-3-agy-profile`, based on `feat/agy-2-acp-driver`.

**Fixtures:**
- Copy lines from the TL's probe logs (`p*.jsonl`; the path is in your brief) only after re-scrubbing them.
- Replace every email, every `user_ids=` URL, the `upgradeUri`, tokens, codes and `AIza…` keys with fixed placeholders (`user@example.com`, `https://example.com/upgrade`, `AIzaFAKE`).
- Keep the session and conversation ids as fresh UUIDs you generate.
- Before committing, `grep -rnE "@[a-z0-9-]+\.(com|dev)|user_ids=|AIza[0-9A-Za-z_-]{10}|ya29\.|1//0" packages/harness/testing/fixtures/agy packages/harness/testing/agy-scenarios` must print nothing.

**Live smoke (Task 7 only):**
- Use `/home/ubuntu/.local/bin/agy` with `gemini-helium` at `low`, a scratch cwd under your own `/tmp`, and at most 5 prompts.
- Set `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, `AGY_ACP_FORCE_FILE_STORAGE=1` and `AGY_CLI_DISABLE_AUTO_UPDATE=1`, and leave HOME untouched.
- Run with **no** `--gemini-dir`, so agy uses its signed-in default. The smoke builds `createAcpDriver({ ...agyProfile, args: () => [...AGY_ARGS] })`. Never point a scratch gemini dir at the account's token.
- Put the hooks in the scratch cwd's `.agents/hooks.json`, as the probes did.
- Never read, copy or print agy's credential files. Never change global agy config. Never run `agy login` / `agy logout`.

## Review Focus

1. **A refusal text holding an API key or a URL with a code** (`key=AIza…`) must reach `error.message` and logs scrubbed. Test in Task 1.
2. **Two children from one `invoke_subagent` with the same Role** must get two cards, matched by `promptHash`; a child whose hash matches nothing takes the oldest free entry. Test in Task 3.
3. **A hook for a child that arrives before the parent's `invoke_subagent` tool call** (hooks race ACP) must be held, not dropped. The tracker keeps unmatched children and matches them when the call arrives. Test in Task 3.
4. **A cron `schedule` with a malformed `CronExpression`** must still give `cron_created` with `nextFireAt: 0`, not throw out of the mapper. Test in Task 3.
5. **`run_command` with `IsDaemon: true`** must not hold Waiting: after the agent's Stop the turn ends with no `waiting` event. Test in Task 3.

---

### Task 1: Refusals and RPC errors

**Files:**
- Create: `packages/harness/src/antigravity/refusals.ts`
- Test: `packages/harness/src/antigravity/refusals.test.ts`

**Interfaces:**
- Produces:
  - `classifyAgyFinal(text: string, hadUsage: boolean): AcpRefusal | undefined`;
  - `classifyAgyToolFailure(text: string): { reasonType: "deny_rule"; reason: string } | undefined` (matches `Matches user-configured deny rule.`; `reason` = the text, cut to 500 chars);
  - `classifyAgyRpcError(err: RpcError, during: "new" | "resume" | "fork"): ErrorEvent`;
  - `scrubAgyText(text: string): string`: replaces `AIza[0-9A-Za-z_-]+` with `AIza…` and `key=[^&\s]+` with `key=…`.
- Applies only when `!hadUsage` or the final text starts (after leading `\n`) with `⚠`.
- Each refusal sets `code` (the `fix` comes from the server's `classifyCredentialError` in PR 4):
  - 429 / `RESOURCE_EXHAUSTED` → `rate_limited { status: "rejected", resetsAt?, rateLimitType: "quota" }`. `resetsAt` = now + "resets in Xh Ym Zs" when present; when it is absent, there is no `resetsAt`, and the server uses the inexact pause.
  - `402` / credits / quota → `error { source: "api", code: "agy_out_of_quota" }`.
  - `Authentication required`, `VALIDATION_REQUIRED`, `verification required`, `do not have a valid license` → `error { source: "api", code: "agy_sign_in" }`.
  - `API_KEY_INVALID` / `API key not valid` → `error { source: "api", code: "agy_key_rejected" }`.
  - Any other `⚠` → `error { source: "api", message: scrubAgyText(text without "⚠ ") }`.
  - `stopReason: "refusal"` is the driver's existing `refusal` path.
- RPC errors:
  - `-32000` on any → `error { source: during === "resume" ? "resume" : "spawn", code: "agy_sign_in" }`;
  - on resume, `-32002` → `code: "resume_missing"` and `-32603` "Failed to read session" → `code: "resume_unreadable"` (the server's `isResumeUnrecoverable` reads these in PR 4);
  - else `code: "agy_rpc_<code>"`.
- Check the `error` event's `code` field name in `packages/shared/src/events.ts` and use it.

- [ ] **Step 1: Write the failing tests** (`test.each` over the F§6 strings, re-scrubbed, plus Paperclip's shapes):
  - `"⚠ … RESOURCE_EXHAUSTED … resets in 2h3m" → rate_limited with resetsAt ≈ now+2h3m`;
  - `"code 429" with no reset → rate_limited without resetsAt`;
  - `"credits balance is too low" → agy_out_of_quota`;
  - `"Authentication required" → agy_sign_in`;
  - `F§6's API_KEY_INVALID text → agy_key_rejected, message has no AIza`;
  - `"⚠ something else key=AIzaSECRET" → plain error, scrubbed`;
  - `"ordinary text with usage → undefined"`;
  - `"the deny-rule failure text → deny_rule"`;
  - `"-32000 on new → spawn agy_sign_in; -32603 on resume → resume_unreadable"`.
- [ ] **Step 2: Run** `pnpm vitest run packages/harness/src/antigravity/refusals.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Commit** `feat(harness): Antigravity refusal and error classifier`.

### Task 2: Tool names → `ToolArgs`

**Files:**
- Create: `packages/harness/src/antigravity/tools.ts`
- Test: `packages/harness/src/antigravity/tools.test.ts`

**Interfaces:**
- Produces:
  - `agyToolArgs(call: AcpToolCall): ToolArgs`;
  - `splitAgyCallId(id: string): { child: string; local: string } | undefined` (`^([0-9a-f-]{36}):(call_.+)$`).
- Mapping by `name`, reading `rawInput`:
  - `run_command` → `shell { command: CommandLine, background: !!WaitMsBeforeAsync || IsDaemon === true }`;
  - `view_file` / `view_file_outline` → `read { path: AbsolutePath }`;
  - `write_to_file` / `replace_file_content` / `multi_replace_file_content` → `edit { files: [TargetFile] }`;
  - `grep_search` / `find_by_name` / `list_dir` → `search`;
  - `read_url_content` / `search_web` → `web`;
  - `invoke_subagent` → `subagent { description: Subagents[0].Role, prompt: Subagents[0].Prompt, subagentType: TypeName unless "self" }` (with several entries: description `"<n> subagents"`);
  - `call_mcp_tool` → `mcp { server: ServerName, tool: ToolName, arguments }`;
  - anything else → `other`.
  - Names not seen in the probes are from agy's tool docs: the smoke (Task 7) records the real names, and the table is fixed before merging.
- Check the exact `ToolArgs` field names in `packages/shared/src/tool-ops.ts` and use them.

- [ ] **Step 1: Write the failing tests** (`test.each`, one row per mapping above, `rawInput` copied from the probe shapes):
  - `"a prefixed child id splits"`;
  - `"call_123 doesn't split"`;
  - `"an unknown tool is other with its name"`.
- [ ] **Step 2: Run** `pnpm vitest run packages/harness/src/antigravity/tools.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Commit** `feat(harness): Antigravity tool names and child call ids`.

### Task 3: The Waiting and subagent tracker

**Files:**
- Create: `packages/harness/src/antigravity/waiting.ts` (`AgyTracker implements AcpTracker`)
- Create: `packages/harness/src/antigravity/hooks.ts` (the hook fold: child cards, progress, the rows ACP never shows)
- Test: `packages/harness/src/antigravity/waiting.test.ts`, `packages/harness/src/antigravity/hooks.test.ts`

**Interfaces:**
- Consumes: `AcpTracker` (PR 2 Task 2) and `HarnessHookPayload` (PR 1).
- Produces: `new AgyTracker(now: () => number = Date.now)`. The rules are spec §5's table, exactly:
  - **`run_command`:**
    - With `WaitMsBeforeAsync` and not `IsDaemon`, still `in_progress` at its next update or the Stop hook: `background_task_started { taskId: callId, callId, kind: "shell", command: CommandLine }`. It holds the wait, and its completed/failed update ends it (`background_task_finished { outcome, summary: "" }`).
    - With `IsDaemon: true`: started the same way, plus `monitor: { persistent: true }`. It doesn't hold the wait. It ends on its update or on a `manage_task` call with `Action: "kill"` naming it.
  - **`schedule`:**
    - With `DurationSeconds`: no task event. It holds the wait as a timer, and `waitState().event` = `waiting { reason: "sleep", durationMs: DurationSeconds*1000 }`. Its completed update ends it.
    - With `CronExpression`: `cron_created { cronId: callId, recurring: MaxIterations !== 1, humanSchedule: CronExpression, nextFireAt }`, where `nextFireAt` = croner's next run in ms, or `0` when it won't parse. Its completed update, or the `MaxIterations`-th firing, gives `cron_deleted`.
  - **`invoke_subagent`:**
    - One entry per `Subagents[i]`, each stored with `promptHash = sha256(Prompt).slice(0,16)`, plus `Role` and `TypeName`.
    - No task event until a child is matched. The call's own `completed` ends nothing.
  - **Hooks (`hooks.ts`):**
    - A child `SessionStart` (`conversationId ≠ rootConversationId`) is matched by `promptHash`, else to the oldest free entry; if no call is known yet, it is held until one arrives.
    - Then `background_task_started { taskId: "<invokeCallId>/<child>", callId: invokeCallId, kind: "agent", description: Role, subagentType: TypeName unless "self" }`. `parentOf(child)` = that key from now on.
    - A child `PostToolUse` → live `subagent_progress { callId: key, description: Role, subagentType, toolUses: n, tokens: 0, durationMs, lastTool }`. The `tokens` live field becomes optional in `live.ts`: change it here and drop the unit in PR 7.
    - A child `PostToolUse` for a tool ACP never shows (`send_message`) → `tool_call` + `tool_result` with `parentCallId: key`.
    - A child `Stop` with `fullyIdle` → `background_task_finished { outcome: error || terminationReason ∈ {error, failed} ? "failed" : "completed", summary: "", usage: { toolUses, tokens: 0, durationMs } }`.
    - A `manage_subagents` call with `Action` `kill` / `kill_all` naming `ConversationIds` → `stopped`.
    - `ownStop` = `hookEventName === "Stop" && conversationId === rootConversationId`.
  - **Other rules:**
    - `waitState()`: `holds` when any holding shell, timer or matched-or-pending subagent is open. `event` = `subagents` if an agent task is open, else `sleep` for a timer, else none.
    - Every start/finish appends a `background_tasks` snapshot.
    - `wakeOrigin()`: `"cron"` when a `schedule` call completed last, `"background_task"` when a shell or subagent finished last.
    - `onStop()` ends every open task `stopped` and every cron (`cron_deleted`).

- [ ] **Step 1: Write the failing tests** (sequences of `onTool` / `onHook` calls → events):
  - `"a background run_command starts a shell task that holds the wait"`;
  - `"a daemon run_command doesn't hold the wait"` (Review Focus 5);
  - `"schedule DurationSeconds 20 → waiting sleep 20000 after Stop, no cron"`;
  - `"schedule CronExpression → cron_created with a croner nextFireAt"`;
  - `"a malformed CronExpression → nextFireAt 0"` (Review Focus 4);
  - `"invoke_subagent with two same-Role entries: children matched by promptHash get two cards"` (Review Focus 2);
  - `"a child with no matching hash takes the oldest free entry"`;
  - `"a child's SessionStart before the invoke call is held, then matched"` (Review Focus 3);
  - `"a child's Stop fullyIdle finishes its card completed; with error, failed"`;
  - `"manage_subagents kill stops the named child"`;
  - `"a child's send_message PostToolUse becomes a tool row under its card"`;
  - `"invoke_subagent completing ends nothing"`;
  - `"Stop with rootConversationId = conversationId is ownStop; a child's isn't"`;
  - `"onStop ends every task stopped and deletes crons"`.
- [ ] **Step 2: Run** `pnpm vitest run packages/harness/src/antigravity/waiting.test.ts packages/harness/src/antigravity/hooks.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(harness): Antigravity Waiting, background tasks and subagent cards`.

### Task 4: The profile and `createAgyDriver`

**Files:**
- Create: `packages/harness/src/antigravity/profile.ts`, `packages/harness/src/antigravity/index.ts`
- Modify: `packages/harness/src/index.ts` (export `createAgyDriver`, `AGY_ARGS`, `AGY_COMMANDS`)
- Test: `packages/harness/src/antigravity/profile.test.ts`

**Interfaces:**
- Produces: `agyProfile: AcpProfile`, `createAgyDriver({ log })`, `AGY_ARGS`, `AGY_COMMANDS` (index signatures).
  - `harness: "antigravity"`; `label: "Antigravity"`.
  - `args(spec)` = `[...AGY_ARGS, "--gemini-dir", spec.env.BROWNIE_AGY_HOME]`. It throws `"BROWNIE_AGY_HOME is missing"` when the variable is unset.
  - `afterInitialize`: `authenticate { methodId: "gemini-api-key" }` when `spec.env.GEMINI_API_KEY` is set, else nothing.
  - `sessionMeta` → undefined (instructions are the gemini dir's `AGENTS.md`).
  - `forkMeta(id)` = `{ jetbrains: { air: { fork: { messageId: id } } } }`.
  - `configOptions(spec)` = `[["model", spec.model], ["thought_level", spec.effort]]`, without unset entries.
  - `usageMeta(u)` reads `_meta.antigravity.turnUsage`.
  - `retryResume(err)` = `err.code === -32603` (F§6: "Failed to read session"; spec §6 counts the second one).
  - The tracker, classifiers, `splitCallId` and `toolArgs` come from Tasks 1-3.
  - Capabilities aren't here: they're in `ANTIGRAVITY` (PR 1).

- [ ] **Step 1: Write the failing tests**:
  - `"args put --gemini-dir last"`;
  - `"args without BROWNIE_AGY_HOME throw"`;
  - `"config options: model then thought_level; effort unset leaves only model"`;
  - `"fork meta is the jetbrains air fork shape"`.
- [ ] **Step 2: Run** `pnpm vitest run packages/harness/src/antigravity/profile.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Commit** `feat(harness): the Antigravity ACP profile and driver`.

### Task 5: The fake `agy acp` and its 18 scenarios

**Files:**
- Create: `packages/harness/testing/fake-agy.mjs`: it imports PR 2's engine from `fake-acp.mjs`, then:
  - answers `initialize` with `agentInfo {name: "Antigravity ACP Server", version: "1.6.4"}` and F§1's capabilities;
  - answers `session/new` with models and configOptions (helium, `thought_level`);
  - emits `available_commands_update` after new;
  - answers `authenticate`;
  - POSTs `hook` steps to `FAKE_AGY_HOOK_URL` with `Authorization: Bearer $BROWNIE_AGENT_TOKEN`;
  - fails `--gemini-dir` missing with exit 2.
- Create: `packages/harness/testing/fixtures/agy/*.jsonl` (scrubbed probe lines) and `packages/harness/testing/agy-scenarios/<name>.json` for:
  - `reply`, `tool-call`, `subagent`, `background-command`, `schedule-wake`, `steer`;
  - `cancel`, `resume`, `resume-missing`, `fork`, `quota-refusal`, `credits-refusal`;
  - `expired-sign-in`, `invalid-key`, `auth-required`, `denied`, `crash`, `compact`.
- Create: `packages/harness/testing/agy.ts` (`createFakeAgy(scenario | name): FakeAgy { bin, dir, log(), cleanup() }`), exported from `testing/index.ts`.
- Test: `packages/harness/src/antigravity/driver.test.ts`

- [ ] **Step 1: Write the failing tests**: one per scenario, through `createAgyDriver` + `localTransport` + `createFakeAgy`, asserting the event sequence by type plus the key fields:
  - `reply`: `session_started{harness:"antigravity", harnessVersion:"1.6.4"}`, `turn_started`, `assistant_text`, `usage{costUsd:null}`, `turn_end{cutId:"step-N", context:{tokens, window:1048576}}`;
  - `subagent`: a card `background_task_started{kind:"agent"}`, a child `tool_call` with `parentCallId` = the card key, permission answered `allow_once` (the fake's log), card finished `completed`;
  - `background-command`: own Stop hook → `turn_end`, no `waiting` (shell only); then the command's update → a self-started `turn_started`, the text, then `turn_end{originKind:"background_task"}` at the prompt's end;
  - `schedule-wake`: the prompt ends, then a pushed update with no prompt open → `turn_started`, the text, then the Stop hook → `turn_end{originKind:"cron"}`;
  - `steer`: one `turn_started`, one `turn_end`;
  - `cancel`: `session/cancel` in the fake's log, `turn_end{terminalReason:"cancelled"}`;
  - `resume`: `session/resume` with `mcpServers`, no replayed events;
  - `resume-missing`: `error{source:"resume", code:"resume_unreadable"}`;
  - `fork`: `session/fork` with `_meta.jetbrains.air.fork.messageId`;
  - `quota-refusal`: `rate_limited` with `resetsAt`;
  - `credits-refusal`: `error{code:"agy_out_of_quota"}`;
  - `expired-sign-in`: `error{code:"agy_sign_in"}`;
  - `invalid-key`: `error{code:"agy_key_rejected"}`, with no `AIza` in any event;
  - `auth-required`: `error{source:"spawn", code:"agy_sign_in"}`, then `exited`;
  - `denied`: `permission_denied{reasonType:"deny_rule"}` and the turn goes on;
  - `crash`: `exited` with no `turn_end`;
  - `compact`: `compacted{trigger:"manual", preTokens > postTokens}`.
- [ ] **Step 2: Run** `pnpm vitest run packages/harness/src/antigravity/driver.test.ts`. Expected: FAIL.
- [ ] **Step 3: Write the fake, the fixtures (run the scrub grep from Global Constraints) and the scenarios.**
- [ ] **Step 4: Run** the test, then every test under `packages/harness/src/antigravity/` and `packages/harness/src/acp/`. Expected: PASS. Then `pnpm --filter @brownie/harness exec tsc --noEmit` and `pnpm biome check packages/harness`.
- [ ] **Step 5: Commit** `test(harness): fake agy acp with 18 scenarios`.

### Task 6: `HarnessProcess.hook` end to end in the fake

**Files:**
- Modify: `packages/harness/testing/agy.ts`: `createFakeAgy` gains `hookSink?: (p: HarnessHookPayload) => void`. A tiny local HTTP server receives the fake's hook POSTs, validates them with `harnessHookPayloadSchema`, and calls the sink, so tests can wire `proc.hook`.
- Test: extend `packages/harness/src/antigravity/driver.test.ts`

- [ ] **Step 1: Write the failing test** `"hooks from the fake reach proc.hook and close a self-started turn"` (the `schedule-wake` scenario with the sink wired to `proc.hook`).
- [ ] **Step 2: Run** it. Expected: FAIL.
- [ ] **Step 3: Implement** the sink server (bind `127.0.0.1:0`; close it in `cleanup()`).
- [ ] **Step 4: Run** it. Expected: PASS.
- [ ] **Step 5: Commit** `test(harness): agy hook posts reach the process`.

### Task 7: Live smoke on the host agy (manual, never CI)

**Files:**
- Create: `packages/harness/scripts/smoke-agy.ts`, run with `pnpm --filter @brownie/harness exec tsx scripts/smoke-agy.ts`.
  - It refuses to run unless `BROWNIE_AGY_SMOKE=1` is set.
  - It writes to `/tmp/<you>-agy-smoke/` only.
  - It prints event types and shape checks, never text, ids or usage figures.

**Prompts (5, no more):**
1. "Reply OK."
2. "Run `echo one` and reply DONE."
3. "Run `sleep 8` in the background (WaitMsBeforeAsync 500), then reply BG."
4. "Use invoke_subagent to start one subagent with Role 'echoer' that runs `echo sub-ok`."
5. "/compact".

**Checks (each prints PASS/FAIL):**
- `session_started.harnessVersion === "1.6.4"`;
- every message chunk has `messageId`;
- `usage_update` has `_meta.antigravity.turnUsage`;
- a child id splits with `splitAgyCallId`;
- the child's `SessionStart` hook's `promptHash` equals sha256 of the entry's `Prompt` (spec §5's open check);
- the hook `toolCall.id` joins the ACP local id;
- the real tool names for the read / edit / search tools used (log the names only);
- whether a per-call `_meta` id comes with MCP calls (for `CALL_ID_META`);
- **whether `agy login --status` rewrites the token file** (PR 5 needs this). Run `agy login --status` (FORCE_FILE env, HOME untouched) once, and compare only `stat` of `~/.gemini/antigravity-cli/antigravity-oauth-token-unified` (mtime, size, inode) before and after. Never open, read, copy or print the file. Record the answer in the PR body and in a comment beside `AGY_TOKEN_FILE`;
- **whether the `-32603` resume error repeats on a retry**: `session/resume` twice on a random UUID, recording both codes. It needs no prompt (proxy review).

**Hooks:** write the scratch cwd's `.agents/hooks.json` pointing at a `node` script inside the scratch folder that appends the allowlisted payload (via `harnessHookPayloadSchema`) to a scratch file.

- [ ] **Step 1: Run the smoke once.** Count the prompts; stop at 5.
- [ ] **Step 2: Fix any shape mismatch** in Tasks 1-5 (with a test for it), and update `tools.ts`'s names.
- [ ] **Step 3: Record the results** in the PR body: the check lines, the prompt count, and the agy version. No ids, emails or text.
- [ ] **Step 4: Delete** `/tmp/<you>-agy-smoke/`.
- [ ] **Step 5: Commit** `chore(harness): agy live smoke script` and open the PR against `feat/agy-2-acp-driver`.
