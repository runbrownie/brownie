---
type: Findings
title: "Antigravity: the ACP spike"
description: "T-23. What agy 1.6.4's ACP server does, confirmed live on the host and against Google's docs before any code: sessions, steering, wake-ups, hooks inside subagents, refusals, sign-in, keyring, trust."
tags: [findings, antigravity, agy, acp, harness, T-23]
---

# Antigravity: the ACP spike (T-23)

Spec: `docs/superpowers/specs/2026-12-24-antigravity.md`. These probes were run by the T-23 tech lead on 2026-12-24, on the shared Linux host (no D-Bus session bus), against `/home/ubuntu/.local/bin/agy` 1.6.4. They ran from scratch workspaces under `/tmp/tl-antigravity`, through a small ACP client that scrubs everything it records. The docs used are `antigravity.google/docs/{ide/extensions/acp, cli/hooks, cli/subagents, cli/permissions, cli/settings, cli/reference, cli/authentication, workspace-trust, rules, customization-discovery}.md` and the CLI CHANGELOG (fetched 2026-12-24).

**Live runs on the signed-in account:**
- 6 `agy acp` processes. Two of them (capabilities, then the process tree) made no model call.
- 13 prompts on `gemini-helium` at thinking level `low`, plus 1 self-started wake-up turn and 1 subagent.

**Runs with no account:** 3 `agy acp` processes and 1 `agy login --no-browser`, all on a scratch HOME or scratch `--gemini-dir`, with no credentials or a bogus API key. Global agy config was changed once, for the deny probe of §10 (CTO-approved), and restored byte-identical. The probes read no agy files other than the documented ones (`hooks.json` payloads, ACP).

## Summary

| Confirm item | Result |
|---|---|
| `session/fork`, `session/resume`, `session/load` | **Pass.** All three are advertised in `sessionCapabilities`. Resume works across processes. Fork can cut after a message. Load replays history. |
| Steering (a prompt while a turn runs) | **Pass**, with a wire detail the driver must handle (§2) |
| Wake-up pushes after a turn | **Pass** for daemon work only. Non-daemon work keeps the turn open (§3). |
| **Hooks inside subagents** | **Pass.** Every hook event fires in the child conversation, with `rootConversationId` = the parent (§4) |
| Deny rules under ACP | **Pass.** A denied call sends no permission request and fails with a fixed text (§10) |
| Workspace trust prompt blocks headless runs | **No.** `agy acp` never asks, and it *loads* a cwd's `.agents/hooks.json` (§5) |
| "⚠" refusal shapes | Two shapes captured live (missing credentials, invalid API key). Quota and expired sign-in come from Paperclip's live-seen list (§6). |
| `AGY_*_FORCE_FILE_*` needed headless | **Yes.** Without `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, agy reports "not signed in" (§7) |

## 1. Capabilities (`initialize`, `session/new`)

- `agentInfo`: `{"name":"Antigravity ACP Server","version":"1.6.4"}`. `protocolVersion: 1`.
- `agentCapabilities`:
  - `loadSession: true`;
  - `sessionCapabilities: {resume, close, load, list, additionalDirectories, fork}`;
  - `mcpCapabilities: {http: true}` (no SSE);
  - `promptCapabilities: {image, audio, embeddedContext}`;
  - `auth.logout`;
  - `_meta.antigravity: {tier, systemPrompt: {append: true}, autoReview, turnUsage}`.
  - Every key also comes in a snake_case twin (`load_session`, `session_capabilities`…), which the driver ignores.
- `authMethods`: `oauth-personal`, `gemini-api-key`, `agent-platform`. `terminal-login` is offered only to clients that advertise terminal auth.
- `session/new` returns:
  - `models.availableModels` as `<family>-<level>` ids. A Google account shows `gemini-helium-{high,xhigh,medium,low}` and `gemini-4-hydrogen-*`; an API key shows `gemini-4-neon-*`, `gemini-4-carbon-*` and so on.
  - `modes`: `default`, `accept-edits`, `plan`. `auto` appears only where the terminal sandbox exists, and not on this host.
  - `configOptions`: `model` (family), `thought_level` (`low|medium|high|xhigh`) and `mode`.
  - `_meta.antigravity.tier` (`{"name":"Antigravity Starter Quota","id":"free-tier","upgradeUri":…}`). The `upgradeUri` carries an account id (`user_ids=`) and must be scrubbed from fixtures.
- `session/set_config_option {configId: "model"|"thought_level", value}` answers with the full `configOptions`. A `config_option_update` follows.
- `available_commands_update` arrives right after `session/new`. It lists `goal`, `compact`, `schedule`, `browser`, `plan`, `grill-me`, `learn`, `usage`, skills and so on.
- `usage_update`:
  - `{used, size}` is the context window: 1,048,576 for helium.
  - During a prompt it also carries `_meta.antigravity.turnUsage {inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens, thoughtTokens, totalTokens}`, cumulative over the prompt.
  - The `session/prompt` result repeats it as `usage`.
  - There's no cost.
- `session_info_update` carries a generated title.
- Message chunks carry `messageId: "step-N"`, the step index in agy's trajectory.

## 2. Steering

Prompt A (`run sleep 25 in the background…`) was open. Prompt B ("Also reply STEERED") was sent 9 s later.

- **A resolved at once** with `{"stopReason":"end_turn","usage":<usage so far>}`, about 14 ms after B was sent.
- The turn went on under **B**. One agent message (`"STARTED\nSTEERED"`) answered both, and B resolved only when the background command had finished, about 26 s later.
- The driver therefore treats "the open prompt resolved while a newer prompt is pending" as *taken over*, not as the end of the turn. Only the newest prompt's resolution ends a Brownie turn. This is `midTurnInput: "steer"`.

## 3. Background work, schedules, and wake-ups

- **Non-daemon background work keeps `session/prompt` open.** That covers `run_command` with `WaitMsBeforeAsync` and `IsDaemon: false`, `schedule` with `DurationSeconds`, and subagents.
  - The tool call stays `in_progress` until the work ends: 25 s for the command and 20 s for the timer.
  - The agent then answers inside the same prompt ("BGDONE", "WOKE") and the prompt resolves `end_turn`.
  - This matches CHANGELOG 1.5.x: "the turn now stays open across background wake-ups until that work finishes … while daemon tasks such as dev servers still let the turn end right away".
  - Between those points the `Stop` hook fires (`fullyIdle` is in its payload), so the agent is idle and waiting while the ACP prompt is still open.
- **Daemon work pushes after the turn.**
  - `schedule {CronExpression: "* * * * *", MaxIterations: 1, IsDaemon: true}` ended its prompt at once.
  - About 46 s later, with no prompt open, `session/update`s arrived: `tool_call_update(schedule, completed)`, then `agent_message_chunk("PUSHED", messageId "step-6")`, then a `usage_update` *without* `_meta`.
  - Nothing on the ACP wire marks the end of a pushed turn. The `Stop` hook fired at the end of it.
  - `IsDaemon` with `DurationSeconds` is refused by the tool ("IsDaemon cannot be used with DurationSeconds").
- **Cancel.** `session/cancel` during a foreground `sleep 60` gave:
  - `tool_call_update(status: "failed", rawOutput.output: "Command was terminated by signal or canceled.…", exit_code: -1)`;
  - then the prompt resolved `{"stopReason":"cancelled", usage}` within 7 ms.

## 4. Subagents and hooks

Prompt: "Use invoke_subagent to start one subagent with Role 'echoer' that runs `echo sub-ok`".

**On ACP:**
- `tool_call invoke_subagent` arrived with `rawInput {Prompt, Role, TypeName: "self"}`. It went `completed` within 0.1 s, with no output and no child id.
- The child's tool call reached the parent's session as `toolCallId: "<childConversationId>:call_…"`, which is **namespaced by the child's conversation id**, with `kind: execute`. Its `session/request_permission` also came to the client (bubbled), with the same prefixed id.
- The child's text and its `send_message` back to the parent did **not** appear on ACP (Google issue #2033).
- The parent's prompt stayed open until the child reported, then said "DONE".

**Hooks** (workspace `.agents/hooks.json`, every event, matcher `*`):
- `SessionStart` fired for the child with `conversationId = <child>` and `rootConversationId = <parent>`.
- After that, every child `PreInvocation`, `PostInvocation`, `PreToolUse`, `PostToolUse` (`run_command`, `send_message`) and `Stop` carried the child's id and the parent's root.
- `toolCall.id` in the hook (`call_3336…`) is the ACP id after the `<child>:` prefix, so hook and ACP rows join exactly.
- The extra payload keys: `PreInvocation {initialNumSteps, invocationNum}`; `Stop {continuationActive, error, executionNum, fullyIdle, terminationReason}`; tool hooks `{stepIdx, toolCall, result, error}`. Docs: the common fields (`conversationId`, `rootConversationId`, `cwd`, `modelName`, `transcriptPath`…), plus `toolCall {id, name, args}`.
- User-level hooks load from `<gemini-dir>/config/hooks.json` when `agy acp --gemini-dir <abs>` is given. This was checked with a bogus API key: `SessionStart`, `PreInvocation` and `Stop` fired.

**So Or's hard requirement holds:** hooks fire inside subagents, and each child's tool calls can be attributed to it.

## 5. Workspace trust and repo customizations

- `agy acp` never asked about trust. Workspace `.agents/hooks.json` in a never-trusted `/tmp` folder **ran**.
- The docs scope workspace trust to "the Antigravity App" ("the Antigravity CLI uses its own separate startup trust prompt", which ACP doesn't show).
- No documented flag or setting turns off repo-level customizations: `.agents/hooks.json`, `mcp_config.json`, `.agents/agents/` and `.gemini/config.json` env.
- So unlike Claude (`--setting-sources user`) and Codex (cwd marked untrusted), **an agy agent's cwd can add hooks and MCP servers**. Spec §9 decides what Brownie does about it.

## 6. Refusals and errors

- **No credentials** (scratch HOME): `session/new` → JSON-RPC error `{"code":-32000,"message":"Authentication required"}`.
- **Invalid API key** (`authenticate {methodId:"gemini-api-key"}`, bogus `GEMINI_API_KEY`):
  - `session/new` succeeds.
  - The prompt yields a single `agent_message_chunk`: `"\n⚠ agent executor error: generating and executing: Error 400, Message: API key not valid. Please pass a valid API key., Status: INVALID_ARGUMENT, Details: [… reason:API_KEY_INVALID …]\n"`.
  - Then `{"stopReason":"end_turn"}` with **no usage**.
  - Paperclip's `classifyAntigravityRefusalText` doesn't match this one, so we add it as a rejected credential.
- **Live-seen by Paperclip** (`antigravity-swarm-guard.ts`, not reproducible here without exhausting Or's plan): `⚠ RESOURCE_EXHAUSTED` / `code 429` (with a "resets in" time), `402` / credits depleted, AI credits balance too low, individual quota reached, `⚠ … Authentication required`, verification required, and "you do not have a valid license". The fake reproduces these.
- **Unknown session ids:**
  - `session/fork`, `session/load` and `session/prompt` → `-32002 "Session not found: <id>"`;
  - `session/resume` → `-32603 "Failed to read session <id>; retry, or load it with session/load"`.
  - The driver treats both on resume as "resume failed", and the existing Start over applies.

## 7. Sign-in and keyring

- Without D-Bus, `agy login --status` logs `Failed to load stored token from keyring, falling back to file …` and then says `Error: not signed in` (exit 1), even though a token file exists.
- With `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` it says `Signed in as <email> (Google OAuth).` (exit 0). **Both FORCE_FILE vars are needed** (`AGY_ACP_FORCE_FILE_STORAGE=1` for `agy acp`). They are undocumented, as Paperclip found.
- `agy login --no-browser` in a PTY (scratch HOME) prints:
  ```
  Open this URL in a browser to sign in with Google:

    https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=…&code_challenge=…&code_challenge_method=S256&prompt=consent&redirect_uri=…&response_type=code&scope=…&state=…

  Paste the authorization code (or full callback URL) and press Enter:
  ```
  With no input it ends `Error: login cancelled: no authorization code was entered`.
- `agy login` takes no `--gemini-dir`, so a sign-in for an account folder sets `HOME` to it.
- `agy acp --gemini-dir <abs>` puts agy's whole tree under that path (`antigravity-cli/` with settings, conversations and token; `config/` with hooks, MCP and projects).

## 8. Fork, resume, load and instructions

- `session/resume {sessionId, cwd, mcpServers}` in a **new process** restored the conversation (the model recalled turn 1). It didn't replay history.
- `session/fork {sessionId, cwd, mcpServers, _meta: {jetbrains: {air: {fork: {messageId: "step-1"}}}}}` returned a new session cut after turn 1 ("One previous user message…").
  - The fork-point meta is documented in the CHANGELOG under a JetBrains namespace.
  - Without it, fork copies the whole conversation.
- `session/load` of the fork replayed `user_message_chunk` and `agent_message_chunk` (with `messageId`s) **before** answering.
- `session/new {_meta: {antigravity: {systemPrompt: {append: "Your codename is PROBE-SEVEN."}}}}`: the agent answered "PROBE-SEVEN".
- `/compact` sent as prompt text ran and resolved `end_turn`.
- The ACP docs say client MCP servers are per session and are not saved into history or forks, so resume, load and fork pass `mcpServers` again.

## 9. Process

- `/proc/<pid>/comm` is `agy`. `agy acp` had no child processes at `session/new`.
- Logs go to `<gemini-dir>/antigravity-cli/log/acp-*.log` unless `--log-file` is given.
- The `stdout` carried only JSON-RPC lines. `stderr` was empty on these runs.

## 10. Deny rules (one probe, global settings, restored)

- **Setup:** no workspace-level settings file is documented, and `agy acp` takes no `--settings` flag, so the probe changed the global `settings.json`. It was approved once by the CTO, checked that no other agy process was running, backed up with `cp -p` (mode 600), and checked by key name only.
- **Probe:** added `permissions.deny: ["command(rm)"]`, then one prompt on helium/low asking the agent to run `rm /tmp/tl-antigravity/ws1/x` once. The file was restored right away (`cmp` byte-identical, mode 600), and the backup was deleted.
- **Result:**
  - `tool_call run_command in_progress`, then **no** `session/request_permission`;
  - then `tool_call_update` `failed`, with content and `rawOutput`: `permission check failed for unsandboxed "rm /tmp/tl-antigravity/ws1/x": Permission denied for unsandboxed(rm /tmp/tl-antigravity/ws1/x). Matches user-configured deny rule.`;
  - the agent then said "Encountered error in tool execution: …", and the prompt resolved `end_turn` with usage.
- **So:** deny rules hold under ACP before any permission request. The fixed suffix `Matches user-configured deny rule.` is what the driver keys `permission_denied` on.
