---
type: Spec
title: "Antigravity: agy as a third harness over a reusable ACP driver"
description: "T-23. Google's Antigravity CLI (agy) runs next to Claude Code and Codex through a new, harness-neutral ACP driver: sessions, steering, wake-ups, Waiting and subagent rows from agy's hooks, Google sign-in and Gemini API keys, deny rules, the image pin and every place a harness shows."
tags: [spec, antigravity, agy, acp, harness, T-23]
---

# Antigravity: agy as a third harness over ACP (T-23)

Findings (live, agy 1.6.4): `2026-12-24-antigravity-findings.md`, cited below as **F§n**. The harness seam is `2026-11-30-harness-pluggable-design.md` and the drive and runners are `2026-12-19-runners-design.md`, cited as **runners §n**. The reference implementation is Paperclip's Antigravity adapter (MIT, read only, `paperclipai/paperclip@09599e2b`).

## 1. Goal and scope

Add **Antigravity** (`agy`, harness id `antigravity`, label "Antigravity") as a third harness. It is driven through **`agy acp`** (ACP v1, JSON-RPC over stdio) by a new **ACP driver** that knows no Antigravity specifics. Antigravity is the driver's first user, and its specifics live in an adapter layer. Claude Code and Codex keep their native drivers.

**Out of scope:**
- Gemini CLI;
- moving Claude Code or Codex onto ACP;
- one image per harness;
- reading agy's undocumented files (transcripts, SQLite, swarm boards, logs);
- showing swarm helpers' insides;
- agy's stream-json mode (exits on slash commands, has no cancel, hangs on background commands; issue #2541).

**Version pin:** agy **1.6.4**, the version every finding was confirmed on.

## 2. Architecture

```
packages/harness/src/acp/                  harness-neutral
  rpc.ts         JSON-RPC 2.0 over the existing line transport (ids, requests both ways, notifications)
  client.ts      initialize, session/{new,resume,load,fork,prompt,cancel,close,set_config_option}
  turns.ts       prompt bookkeeping: steering, pushed turns, cancel (§4)
  mapper.ts      session/update → HarnessEvent (text, thought, tool_call/_update, plan, usage, commands)
  driver.ts      createAcpDriver(profile): HarnessDriver
  profile.ts     AcpProfile: what a harness plugs in (args, env, session _meta, fork meta, child-id split,
                 refusal classifier, tool-name → ToolArgs, background/waiting rules)
packages/harness/src/antigravity/          the Antigravity profile
  profile.ts  refusals.ts  tools.ts  waiting.ts  hooks.ts (hook payload → events)
packages/harness/testing/fake-agy.mjs + agy-scenarios/*.json
apps/server/src/harnesses/antigravity/      the server adapter (HarnessAdapter)
  adapter.ts workspace.ts credential.ts models.ts settings-json.ts verify.ts sign-in/
apps/server/src/routes/harness-hooks.ts     POST /api/harness-hooks (from `bwn hook`)
apps/cli/src/commands/hook.ts               `bwn hook`
```

The **ACP profile** is the reuse seam. A future native-ACP harness adds a profile and an adapter and touches nothing in `acp/`. The driver depends only on what ACP v1 defines: `initialize` capabilities decide what it calls (for example, no `session/fork` → no From main). Everything agy-specific is a profile hook, including:
- `_meta.antigravity.*` and `_meta.jetbrains.air.fork`;
- the `<child>:call_…` id split;
- the "⚠" refusals and agy's tool names.

## 3. Process and launch

- **Command:** `<agy> acp --gemini-dir <configDir> --disable-telemetry`, with the cwd set to the process's cwd. One `agy acp` per Brownie process. `--process-per-session` is not used: Brownie already runs a process per session.
- **Env:**
  - `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, `AGY_ACP_FORCE_FILE_STORAGE=1`. These are undocumented and required on headless hosts (F§7). Paperclip uses them too, and they are tied to the pin.
  - `AGY_CLI_DISABLE_AUTO_UPDATE=1`.
  - Plus the credential's env (§8).
  - HOME is untouched, so the agent's own tools see their usual home.
- **The config dir is the gemini dir.** It sits on the drive in the owner's folder: `.agy-home` for the owner, `.agy-home-<sessionRef>` for a session, the same as `.codex-home`. agy keeps everything under it (F§7). Brownie writes:
  - `antigravity-cli/settings.json` (generated, read-only): `permissions.deny` (§7) and `modelProvider` for an API key;
  - `config/hooks.json` (generated, read-only, rewritten every start): §5;
  - `AGENTS.md` (the generated instructions, the adapter's `contextFile`). It is a documented global rules file and always on. Measured: about 5.4k tokens for a large org, and about 8.8k with a 6 KB persona and 7 KB of inlined notes. agy's rules budget is 20k. Notes are inlined (`notesBy: "inline"`), as for Codex.
  - `config/skills/<name>` → server links to the effective skills;
  - the token link, for a Google sign-in only (§8).
  - It **empties** `config/agents`, `config/plugins`, `config/rules` and `config/mcp_config.json`, so an agent can't plant a customization beside Brownie's.
- **`binary`:**
  - name `agy` (`/proc/<pid>/comm` = `agy`, F§9);
  - host `BROWNIE_AGY_BIN`, docker `BROWNIE_DOCKER_AGY_BIN` (`/usr/local/bin/agy`);
  - image label `io.brownie.agy.version`.
- **Instructions' harness lines** (`instructions.notes`):
  - "Never run `agy logout` or `agy login`: they sign out every agent on the account."
  - "Some actions are blocked by policy; if you need one, ask your manager."
  - "No one can answer here. Use send_message to ask your manager, or decide yourself." (`ask_question` gets no answer, §7.)

### 3.1 Repo customizations: refuse to start

agy under ACP shows no trust prompt and loads a cwd's executable customizations (F§5), and there's no documented switch to turn that off. Claude (`--setting-sources user`) and Codex (cwd marked `untrusted`) both keep the rule that nothing in the cwd adds hooks or MCP servers, so an Antigravity start enforces it by **refusing**.

**What's checked:** the cwd and each parent up to its repository root (the folder holding `.git` or a non-colocated `.jj`), or only the cwd when it isn't in a repository. That is exactly agy's discovery walk (customization-discovery docs). At each level:
- in `.agents/`, `.agent/`, `_agents/` and `_agent/`: `hooks.json`, `mcp_config.json`, `agents/` and `plugins/`;
- and `.gemini/config.json` (env vars).

Rules, skills, `AGENTS.md` and `GEMINI.md` are inert and stay allowed.

**The refusal** is a `WorkspaceError(…, "config")` naming the first file found (CPO, final): "Antigravity won't start here: `.agents/hooks.json` would add its own hooks or MCP servers. Remove it. Antigravity settings come from Configure." It refuses only the exact files agy loads. If Google documents a trust switch for `agy acp`, Brownie moves to it and drops the refusal, the way Codex uses `trust_level: "untrusted"`.

## 4. Turns, steering, cancel, wake-ups

The driver keeps a queue of open `session/prompt` requests and a **turn** state. Brownie's turn is not agy's prompt.

| Wire | Brownie |
|---|---|
| First `session/prompt` while idle | `turn_started` |
| A Brownie message while a turn runs | another `session/prompt` (**steer**, `midTurnInput: "steer"`), then `input_accepted` |
| A prompt resolves while a newer one is pending | nothing: the turn was taken over (F§2) |
| The newest prompt resolves `end_turn` / `max_tokens` / `max_turn_requests` | `turn_complete` with usage |
| … resolves `cancelled` | the interrupt's end, as today |
| … resolves `refusal`, or the final text is a "⚠" refusal (§6) | `error` with the classified fix |
| A `session/update` with **no prompt open** | `turn_started` (self-started, `selfStartedTurns`), then its events |
| A pushed turn's end | the agent's own `Stop` hook (`conversationId` = the session's), then `turn_complete` (F§3). There's no timer. If that hook's POST is lost, the open pushed turn closes on the next certain event: the next prompt goes out, the session ends or resumes, or the process exits. |

- **Cancel and stop:** `control("interrupt")` sends `session/cancel`. It also stops the session's subagents and background tasks (CHANGELOG 1.5.x). `stop()` sends `session/close`, then closes stdin, then signals.
- **Compact:** `control("compact")` sends the prompt text `/compact` (advertised in `available_commands_update`, F§8) and emits `compacted` with pre and post sizes taken from the `usage_update`s around it.
- **`stop_task`:** not supported. There's no ACP verb for it, and the capability stays off.
- **Commands:** `commands()` comes from `available_commands_update`, waiting at most 5 s after `session/new`. `slashCommands: true`. The composer sends `/<name> args` as prompt text.

## 5. Waiting and subagents (Or's hard requirement)

**What Waiting means for agy.** Non-daemon background work keeps agy's prompt open, so the agent is idle but the ACP turn is still running (F§3). Brownie shows that as **Waiting**, the same way Claude agents show it.

The driver tracks the background tasks from the tool calls themselves, with no undocumented sources:

| agy tool call | Background task (`background_task_started`) | Ends (`background_task_finished`) |
|---|---|---|
| `run_command` with `WaitMsBeforeAsync` that is still `in_progress` after the async threshold (`IsDaemon` false) | `kind: shell`, `command` from `CommandLine` | its `tool_call_update` completed or failed |
| `run_command` with `IsDaemon: true` | `kind: shell`, `persistent` (doesn't hold Waiting) | its update, or `manage_task kill` |
| `schedule` (`DurationSeconds`, or `CronExpression` with or without `IsDaemon`) | `cron_created` (human schedule from the args; `nextFireAt` computed) | `cron_deleted` when its call completes (one-shot) or `MaxIterations` is reached |
| `invoke_subagent`, one per entry in `Subagents[]` | `kind: agent`, `description` = Role, `subagentType` = TypeName | the child's `Stop` hook with `fullyIdle`, a `manage_subagents kill`/`kill_all`, the parent's cancel, or the session's end |

When the agent's own `Stop` hook fires while the prompt is open and Waiting tasks exist, the driver emits `waiting {reason: "subagents"}` if any agent task is open, and `"sleep"` otherwise. `background_tasks` snapshots follow every change.

**Subagent rows.** Each `invoke_subagent` entry becomes a subagent row, keyed by the child's **conversation id**. The child id is learned from the first hook with `rootConversationId = <agent's conversation>` and `conversationId ≠ root` (its `SessionStart`), matched to the oldest open `invoke_subagent` entry without an id. Then:
- **Progress (`progress.toolUses`, `lastTool`)** comes from the child's `PreToolUse` and `PostToolUse` hooks (F§4).
- **Child tool calls on ACP** (`toolCallId = "<child>:call_…"`) become `tool_call` and `tool_result` events with `parentCallId` = the row's `invoke_subagent` call id. Hook ids join them exactly. Calls that never show on ACP (F§4: `send_message`) come from the hooks as `tool_call` events with `parentCallId`.
- **Text:** none. agy drops child text on ACP (#2033), and the rows show only tool activity. This is the "only what agy reports" case in the brief. **Hooks do fire in subagents**, which was confirmed live.
- **Permission requests** from children are answered by the same policy (§7).

### 5.1 The hook channel

`config/hooks.json` is generated by Brownie and rewritten every start. It holds a single hook named `brownie`, on `SessionStart`, `PreToolUse`, `PostToolUse`, `PreInvocation`, `PostInvocation` and `Stop` (matcher `*` on the tool events). Its command is `<bwnPath> hook antigravity`.

**`bwn hook antigravity`:**
- reads stdin (capped at 256 KB);
- keeps only `hookEventName`, `conversationId`, `rootConversationId`, `toolCall.{id,name}`, a fixed per-tool allowlist of short args (`CommandLine` truncated to 500 chars, `Role`, `TypeName`, `Action`, `ConversationIds`, `DurationSeconds`, `CronExpression`, `IsDaemon`, `WaitMsBeforeAsync`), `error` (a boolean only), `fullyIdle` and `terminationReason`;
- never forwards `lastUserInput`, `result`, `transcriptPath` or other args;
- POSTs them to `POST /api/harness-hooks` with `BROWNIE_AGENT_TOKEN`, with a 3 s timeout;
- always exits 0 and prints `{}`, so agy never blocks on it (hooks fail open).

**The route** authenticates the agent, validates the body with zod (types and lengths, unknown keys dropped), and hands it to that agent's running process (`HarnessProcess.hook?(payload)`), which folds it into its events. An agent can fake only its own rows: its token is tied to it. A hook for a process that's gone is dropped (204).

## 6. Errors and refusals

**Classification** (the adapter's `classifyCredentialError`, plus the driver's mapping). The driver reads the **last assistant text of a prompt that resolved with no usage**, or whose final chunk starts with `⚠` (after `\n`):

| Shape | Event | Copy (CPO, final) |
|---|---|---|
| `⚠ … RESOURCE_EXHAUSTED` / `code 429` / `Error 429` (with or without a reset time) | `rate_limited` on the credential, `resetsAt` from "resets in …" when given | the standard limit notice |
| `402`, credits depleted, "credits balance is too low", "insufficient credits", "quota reached/exceeded/exhausted" | the standard limit error (not retried) | "Antigravity credential {name} is out of quota." |
| `⚠ … Authentication required`, `VALIDATION_REQUIRED`, verification required, "do not have a valid license" | credential error; a Google sign-in is marked lost (`lostSignIn`) | "Antigravity credential {name} needs you to sign in again." |
| `⚠ … API_KEY_INVALID` / `API key not valid` (F§6, new) | credential `rejected` | "Google rejected this key." |
| JSON-RPC `-32000 Authentication required` on `session/new`, resume or load | the same as the sign-in row | |
| Any other `⚠` final text | an ordinary `error` with agy's text (the key is never echoed: §8 scrub) | |

- **Resume:** both `-32002` and `-32603 "Failed to read session"` on `session/resume` count as **resume failed**. `isResumeUnrecoverable` is true for `-32002` and for a second `-32603`, and the existing **Start over** is the fallback.
- **Crash:** exit with no `turn_complete` → the existing `error` path.

## 7. Permissions

- **Mode:** sessions run in agy's `default` mode. The driver answers every `session/request_permission` (including a child's bubbled ones) with its `allow_once` option, never `allow_always`. agy then writes no approval into its settings, and Configure stays the only place permissions are set. agy evaluates the deny rules first (Deny > Ask > Allow; permissions docs, CHANGELOG 1.5.x), so a denied action never reaches the client (confirmed live, F§10). `--dangerously-skip-permissions` is not used, because whether it skips deny rules isn't documented.
- **No ask mode:** headless agy soft-denies quietly, and there's no human in the loop.
- **Denials (live, F§10):** a denied call sends no permission request. Its `tool_call_update` goes `failed` with `permission check failed for unsandboxed "<cmd>": Permission denied for unsandboxed(<cmd>). Matches user-configured deny rule.`, and the turn goes on. The driver matches `Matches user-configured deny rule.` and emits `permission_denied {callId, toolName, reasonType: "deny_rule", reason}`, so `permissionDenials: true`.
- **Elicitation and questions:** `ask_question` gets no answer (the request is answered "cancelled"), and the instruction note says no one can answer.
- **The deny rules:** `permissions.deny` in `antigravity-cli/settings.json`, in agy's own `action(target)` syntax (`command(...)`, `read_file(...)`, `write_file(...)`, `read_url(...)`, `execute_url(...)`, `download_url(...)`, `mcp(server/tool)`).
  - Validated by the shared `antigravityPermissions` policy: the action is one of the seven, the target is non-empty, and `regex:` compiles.
  - `loosens` = a deny rule that was removed.
  - Always added: `command(agy logout)`, `command(agy login)`, and the same with each absolute agy path, as Codex does for `codex logout`.
- **`bwn run` mirror** (`mirrorAgyRules` in `workspace/bwn-rules.ts`, beside the others): each `command(<p>)` also gets `command(bwn run <p>)`, `command(bwn run -- <p>)` and the same with `bwnPath`. A `regex:` rule gets the same twins with the `bwn run` tokens as literal tokens before its pattern.
  - `bwn run` takes any number of `--env` pairs (there's no cap), and agy's command regex matches token by token. So no `--env` twins are generated: it's the same accepted gap as Codex's prefixes, and spec §5.5a gains a note beside Codex's. A table-driven test pins the twins.
- **The form:** an **Antigravity permissions form** on Configure. It's a list of deny rules (action picker + target), with no shared permission language. Design goes to the designer.
- **Host runner:** `localRisk: "antigravity"`. A human acknowledges, as for Codex.

## 8. Credentials and sign-in

**Kinds** (`credentialKindSchema` gains `google`): harness `antigravity` takes `google` (Google sign-in) and `api_key` (Gemini API key). The DB check gains the `antigravity` clause. A `google` credential has an `accountKey` and no `valueEnc`, like `chatgpt`.

**Gemini API key:**
- `deliverCredential` → env `GEMINI_API_KEY`, and the generated `settings.json` sets `modelProvider: "gemini"`. The driver calls `authenticate {methodId: "gemini-api-key"}` right after `initialize`.
- It unsets `GOOGLE_*` and `GEMINI_*` from the agent's yaml env and secrets, so they can't override it.
- `verifyCredential("api_key")` → `GET https://generativelanguage.googleapis.com/v1beta/models?key=…` (200 = ok, 400 or 403 = rejected, otherwise unreachable). The key never reaches a log or an error text: the error mapper scrubs `AIza…` and `key=`.

**Google sign-in** (the Terms in the brief). The token stays in agy's own file per account, and Brownie never reads it:
- **Account folder:** `/accounts/antigravity/<accountKey>/`, holding agy's tree under `.gemini/`.
- **Sign-in:** the server runs `agy login --no-browser` in a PTY with `HOME=<account folder on the runner>` and the FORCE_FILE env, on the same runner path Codex's ChatGPT sign-in uses.
  - It shows the URL from the line after "Open this URL in a browser to sign in with Google:" (F§7).
  - It takes the pasted code (or callback URL) and writes it with a newline.
  - Then `agy login --status` (same HOME and env) must exit 0. Its documented line `Signed in as <email> (Google OAuth).` gives the **account key** = `sha256(lowercased email)[:16]`, so the same account maps to the same folder. The email itself is shown once to the person and stored nowhere.
  - If the token file named in `AGY_TOKEN_FILE` isn't there after a status of 0, the sign-in fails with "Sign-in didn't complete. Try again."
- **The token file** is `AGY_TOKEN_FILE = "antigravity-cli/antigravity-oauth-token-unified"`, one constant, pinned with the agy hash.
  - Each agent's start makes `<gemini-dir>/antigravity-cli/antigravity-oauth-token-unified` a **server link** to the account's file, read-write, so agy's refreshes reach every agent on the account.
  - A link that agy's atomic rewrite replaced is restored on the next start and logged as `google.link_restored` (Codex's `syncAccountLink` pattern).
  - Any other credential leaves no such link.
- **Consent note** beside the Google sign-in (CPO, final): "Sign in with your own Google account. Google's terms don't allow sharing one person's plan with other people's agents."
- **Name:** the credential's name defaults to the email shown at sign-in, and people can edit it. The email is stored nowhere else.
- **A second sign-in to the same account** lands in the same folder (same key) and replaces the token there. Every agent on the account keeps working through its link.
- **Status check, at sign-in and at every start:** `agy login --status` with `HOME=<account folder>` and the FORCE_FILE env must exit 0, and the agent's link must resolve to the account's file. A failure at sign-in is "Sign-in didn't complete. Try again."; at a start it's the lost-sign-in state ("Antigravity credential {name} needs you to sign in again."). So an agy bump that renames the token file fails loudly, never as a silently signed-out agent.
- **Why a file link and not a folder link** (the CPO's preference, conditional): agy's per-account folder (`antigravity-cli/`) also holds each agent's `settings.json` (its deny rules) and its conversations, so linking the folder would mix agents.
- **Lost sign-in:** a sign-in refusal (§6) marks the account lost, and its agents get the existing lost-sign-in notice and Inbox item.

## 9. Sessions: main, Empty and From main

- **Main:** `session/new {cwd, mcpServers}`; restarts use `session/resume {sessionId, cwd, mcpServers}`. Resume doesn't replay (F§8). On a resume failure (§6), the existing Start over applies.
- **Empty:** `session/new`.
- **From main:** `session/fork {sessionId: <main's>, cwd, mcpServers, _meta: {jetbrains: {air: {fork: {messageId}}}}}`.
  - `messageId` is the last `messageId` of the source's **last completed turn**. The driver records it on `turn_complete`, and the server stores it with the agent's harness session.
  - `ForkPoint` gains `{ sessionId: string; messageId: string }`, opening the union to ACP.
  - `contextTokens` and `contextWindow` come from the source's last `usage_update` (`used`, `size`).
- **`mcpServers` are passed on every new, resume, load and fork.** agy keeps them per session and doesn't save them (F§8).
  - Stdio entries `{name, command, args, env}` and HTTP entries `{type: "http", name, url, headers}`.
  - Brownie's own MCP server goes as HTTP with its bearer header.
  - SSE isn't offered: a server that's SSE-only is a `configIssues` entry ("Antigravity can't use SSE MCP servers. Use a Streamable HTTP URL.").
  - Secrets referenced by a server are wrapped with `bwn run`, as for Codex.
- **`session/load`** is used only by the fake's tests, never by a start. Brownie's own history is the record.

## 10. Models, efforts and usage

- **Models:**
  - `models(credential)` runs `agy acp` once per credential (cached for 10 min) in a **throwaway gemini dir** (the credential's env or token link; the dir is deleted afterwards, so no empty session lands in any agent's history), using `initialize` → `session/new` → `session/close` with no prompt and no tokens spent.
  - It lists `configOptions.model.options` (families, for example `gemini-helium`), and `efforts` = `thought_level.options` (`low`, `medium`, `high`, `xhigh`).
  - Before anything is listed, the adapter offers a static default (`gemini-helium` / `low`… from the pin).
- **Apply:** `session/set_config_option` for `model`, then `thought_level`, after new, resume and fork (F§1).
- **Usage:**
  - `usage_update._meta.antigravity.turnUsage` (or the prompt's `usage`) → `turn_complete.usage` (input, output, cache read and write, thought).
  - `used` and `size` → context size and window.
  - There's no cost: agy reports none, and the UI shows tokens only.
- **Capabilities** (`HarnessCapabilities` for antigravity):

| capability | value | why |
|---|---|---|
| backgroundTasks | true | §5 |
| monitors | false | no agy equivalent |
| subagents | true | §5 |
| crons | true | `schedule` → cron_created |
| compaction | true | `/compact` |
| slashCommands | true | `available_commands_update` |
| interrupt | true | `session/cancel` |
| rateLimitSignals | false | agy gives no per-credential status, only refusals |
| permissionDenials | true | §7 |
| midTurnInput | `"steer"` | F§2 |
| selfStartedTurns | true | F§3 |
| sessions | true | `session/fork` |

## 11. Everywhere a harness shows

- **Shared plumbing:**
  - `harnessIdSchema` gains `antigravity`;
  - `HarnessMeta.permissionsFile` gains `"settings.json"` for agy (it reuses the name, so the folder-scoped `foreignConfigFile` copy has to name the harness);
  - `binary.name` / `imageLabel` unions;
  - `ForkPoint`;
  - the MCP tool-call id keys in `mcp/server.ts`: agy calls MCP through `call_mcp_tool`, with `ServerName` and `ToolName` in args;
  - the drive layout regex (`.agy-home(-…)?/(AGENTS.md|antigravity-cli/settings.json|config/hooks.json)` generated and read-only);
  - runner `CHECK_ORDER` (an `agy` binary check);
  - credential kinds plus the DB check;
  - `credentials_google_shape`.
- **Server branches:** `session-service.ts`, `start-over.ts`, `credential-service.ts`, `routes/profiles.ts`, `runners/move.ts` and `runners-service.ts` gain an antigravity arm (each is a `switch` over `HarnessId` with exhaustiveness, so the compiler finds the rest).
- **Chief of Staff:** its harness choice lists all three. The `"claude"` fallbacks that pick a harness for a new agent become "the org's default harness": the first with a usable credential, in the order Claude, Codex, Antigravity (CPO). `app.ts`'s `SIGN_IN_HARNESS` stays Claude: it is Claude's token sign-in.
- **Web:** the logo, the harness picker, onboarding connect and meet (Antigravity's sign-in and key), profiles, cross-harness spawn, the consent note, config fields and scope, run settings, the add-credential form (Google sign-in and Gemini API key), and the Antigravity permissions form. Design goes to the designer.
- **Docs:** `apps/docs/.../harnesses/antigravity.md`: sign-in, keys, deny rules, what Waiting and subagent rows show (no child text), the refused repo customizations, and the undocumented env vars it relies on.
- **No "Preview" label.**

## 12. Image

`images/base`:
- `agy-version` (`1.6.4`) and `agy.sha256`;
- the Dockerfile downloads Google's `linux-x64` / `linux-arm64` tarball from `storage.googleapis.com/antigravity-public/antigravity-cli/<build>/…` (Paperclip's `antigravity-cli-distributions.json` layout), verifies the hash, and installs `/usr/local/bin/agy`;
- label `io.brownie.agy.version`;
- `check-binaries.sh` checks it;
- `ENV AGY_CLI_DISABLE_AUTO_UPDATE=1` is set in the image as well as per process.

**#362 rule:** root commands in the Dockerfile and entrypoints use **absolute paths and the fixed system PATH**, never the agent's PATH. The dev finds the 1.6.4 build id from Google's release listing. Boot probe: `agy --version`.

## 13. Testing

- **Fake binary:** `packages/harness/testing/fake-agy.mjs` speaks ACP v1 as agy 1.6.4 does (F§1-§8, shapes copied from the scrubbed probe logs). Scenarios in `agy-scenarios/`:
  - `reply`, `tool-call`, `subagent` (the prefixed child ids, a bubbled permission, hook posts), `background-command`, `schedule-wake` (a push with no prompt open), `steer`, `cancel`, `resume`, `resume-missing` (`-32603`), `fork`, `quota-refusal` (429 with reset), `credits-refusal`, `expired-sign-in`, `invalid-key`, `auth-required` (`-32000`), `denied`, `crash`, `compact`.
  - The fake also POSTs hook payloads to a URL given in its env, so the route is tested end to end.
- **No live agy in CI.**
- **One live smoke** by the dev of the driver PR, on the host agy: `gemini-helium` at `low`, a scratch workspace, at most 5 prompts. It re-checks the shapes in the findings, and the run count is reported. The dev of the sign-in PR doesn't run a live sign-in: it would re-run login on Or's account. It's covered by the fake's PTY script and the findings.

## 14. Stack

Each PR is green on its own. The size is about Codex #242 plus part of #244.

1. **Shared plumbing:** the id enum, kinds, the DB check, `ForkPoint`, `permissionsFile`, binary and image unions, the drive regex, `CHECK_ORDER`, the exhaustive switches with stub arms (an antigravity start refuses "Antigravity isn't installed" until PR 4), and the `HARNESSES.antigravity` meta and policy.
2. **ACP driver** (`packages/harness/src/acp`), tested against a minimal generic fake ACP agent.
3. **Antigravity profile and fake `agy acp`** (`packages/harness/src/antigravity`, `fake-agy.mjs`, scenarios), plus the live smoke.
4. **Server adapter:** workspace (gemini dir, settings, hooks.json, AGENTS.md, the empty folders, §3.1), the API-key credential and verify, models, the `bwn hook` command plus the route plus `HarnessProcess.hook`, and Waiting and subagent rows end to end.
5. **Google sign-in:** the PTY login, the account folder, the token link, lost sign-in, consent.
6. **Permissions:** the policy, the `settings.json` deny, the `bwn-rules` mirror, Host acknowledgement, and the Configure form.
7. **UI:** the logo, picker, onboarding, profiles, spawn, Chief of Staff, the add-credential form, credentials in Settings.
8. **Image** (Dockerfile, pins, label, checks) and **docs** (`apps/docs`).

## 15. Open risks

- **Undocumented pieces** (tied to the 1.6.4 hash and re-checked on every bump): the FORCE_FILE env vars, the token file name, the `_meta.jetbrains.air.fork` meta, the hook payload extras (`fullyIdle`) and the "⚠" text shapes.
- **#2079 / #2033:** today child calls are prefixed and child text is dropped. If Google changes either one, the rows fall back to hooks only.
