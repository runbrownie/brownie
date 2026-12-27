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

**The refusal** is a `WorkspaceError(…, "config")` naming the first file found, its path relative to the workspace or the repo root (CPO, final): "Antigravity won't start: the workspace has {path}, which would add {hooks | MCP servers | agents | plugins | environment variables} Brownie doesn't control. Remove it, then Restart." It shows as Errored with Restart, plus "Open in Files" when the file is in the drive. It refuses only the exact files agy loads. If Google documents a trust switch for `agy acp`, Brownie moves to it and drops the refusal, the way Codex uses `trust_level: "untrusted"`.

**On Docker the home is scrubbed instead (D38, R2).** There the cwd is `/home/agent`, the agent's own home volume, so the walk would find whatever the agent wrote into its home and refuse every later start. Instead, the adapter's `dockerHomeScrub` lists the same files under `$HOME`, and the first live process of the workspace removes them before agy starts, as Codex does for `.agents/skills`:
- in `.agents/`, `.agent/`, `_agents/` and `_agent/`: `hooks.json`, `mcp_config.json`, `agents` and `plugins`;
- and `.gemini/config.json`.

`.agents/skills` and the other inert files stay. Host keeps the refusal: there the home is the person's own and is never scrubbed.

**The scrub is never silent (CPO).** The home-scrub exec prints each entry it actually removed, and the start posts one notice line per file, in the existing start-notice path (as the MCP notice): "Removed {path} from this agent's home: it would add {hooks | MCP servers | agents | plugins | environment variables} Brownie doesn't control. Antigravity settings come from Configure." Nothing there means no notice. How the exec reports it (#362 holds):
- The script stays one `/bin/sh -c` constant with the fixed root-exec `PATH`, the paths as argv, never interpolated. It uses only shell builtins (`[`, `printf`) plus the `rm` it already runs: `rc=0; for p in "$@"; do if [ -e "$HOME/$p" ] || [ -L "$HOME/$p" ]; then if rm -rf -- "$HOME/$p"; then printf '%s\n' "$p"; else rc=1; fi; fi; done; exit $rc`. `-L` catches a dangling link. `rc` also stops a later success from hiding an earlier `rm` failure, which today's one-liner allows.
- The server keeps only the stdout lines that are exactly one of the entries it asked for, once each, in its own order. Anything else is ignored, which fails closed. A non-zero exit is still "Could not clear the harness's user folders in the container."
- Codex's scrub runs the same script, but its entry has no `adds`, so it never gets a notice. Its behavior is otherwise unchanged.

**A start that joins a live workspace** skips the scrub, since that home is in use. It runs the same loop without the `rm` (check only), over the entries that have an `adds`. If any exists, the start refuses with the §3.1 copy above ("the workspace has .agents/hooks.json, …"), because the cwd is that home. Without this check, a joined start would load a file the scrub never removed.

## 4. Turns, steering, cancel, wake-ups

The driver keeps a queue of open `session/prompt` requests and a **turn** state. Brownie's turn is not agy's prompt. Brownie's turn follows what the agent is doing, the way Claude's does: it ends when the agent stops and waits, even if agy's prompt stays open behind that wait (design review M1).

| Wire | Brownie |
|---|---|
| First `session/prompt` while idle | `turn_started` |
| A Brownie message while a turn runs | another `session/prompt` (**steer**, `midTurnInput: "steer"`), then `input_accepted` |
| A Brownie message while **Waiting** (no Brownie turn open, agy's prompt still open) | `turn_started`, then a `session/prompt` that steers agy's open prompt (F§2) |
| A prompt resolves while a newer one is pending | nothing: the turn was taken over (F§2) |
| The agent's own `Stop` hook while agy's prompt is open **and Waiting tasks are open** (§5) | `turn_end` with the usage so far. agy's prompt stays open, and the driver keeps it. |
| The newest prompt resolves `end_turn` / `max_tokens` / `max_turn_requests` with a Brownie turn open | `turn_end` with usage |
| … with no Brownie turn open (the wait ended inside the same prompt) | it closes the self-started turn below |
| … resolves `cancelled` | the interrupt's end, as today |
| … resolves `refusal`, or the final text is a "⚠" refusal (§6) | `error` with the classified fix |
| Any `session/update` with **no Brownie turn open** (a wake-up inside the still-open prompt, or a push with no prompt open) | `turn_started` (self-started, `selfStartedTurns`) with an `origin`: `background_task` when a shell or subagent just finished, `cron` when a `schedule` call just completed. Then its events. |
| A self-started turn's end | the agent's own `Stop` hook (`conversationId` = the session's), or the open prompt resolving, then `turn_end` (F§3). There's no timer. If the hook's POST is lost, the turn closes on the next certain event: the next prompt goes out, the session ends or resumes, or the process exits. |

**Status** follows from this, exactly as for Claude:
- while subagents run, the agent is **Working**, with the "Waiting on subagents" timeline row;
- with only shells or timers open, it is **Waiting**.

**Stopping a wait:** with no Brownie turn open there's no Stop. The background-tasks popover gets one **"Stop all background work"** action, which sends `session/cancel` (agy has no per-task stop: `stop_task` stays off). See §16 for the copy.

- **Cancel and stop:** `control("interrupt")` sends `session/cancel`. It also stops the session's subagents and background tasks, daemons such as a dev server included (CHANGELOG 1.5.x). Stop's tooltip and the composer hint say so for Antigravity (CPO): "Stops the turn, its subagents and all background work, including servers it started." `stop()` sends `session/close`, then closes stdin, then signals.
- **Compact:** `control("compact")` sends the prompt text `/compact` (advertised in `available_commands_update`, F§8) and emits `compacted`. Its `preTokens`/`postTokens`, taken from the `usage_update`s around it, are included only when post < pre; otherwise (the context didn't shrink, or a size is unknown) `compacted` carries neither, and the marker reads "Compacted (manual)" with no figures (D36). Both fields are optional in `harnessEventSchema`.
- **`stop_task`:** not supported. There's no ACP verb for it, and the capability stays off.
- **Commands:** `commands()` comes from `available_commands_update`, waiting at most 5 s after `session/new`. `slashCommands: true`. The composer sends `/<name> args` as prompt text.

## 5. Waiting and subagents (Or's hard requirement)

**What Waiting means for agy.** Non-daemon background work keeps agy's prompt open, so the agent is idle but the ACP turn is still running (F§3). Brownie shows that as **Waiting**, the same way Claude agents show it.

The driver tracks the background tasks from the tool calls themselves, with no undocumented sources:

| agy tool call | Background task (`background_task_started`) | Ends (`background_task_finished`) |
|---|---|---|
| `run_command` with `WaitMsBeforeAsync` that is still `in_progress` after the async threshold (`IsDaemon` false) | `kind: shell`, `command` from `CommandLine` | its `tool_call_update` completed or failed |
| `run_command` with `IsDaemon: true` | `kind: shell`, `persistent` (doesn't hold Waiting) | its update, or `manage_task kill` |
| `schedule` with `DurationSeconds` (a one-shot timer, not a cron) | `waiting {reason: "sleep", durationMs}` while it holds the turn; no `cron_created` | its `tool_call_update` completed |
| `schedule` with `CronExpression` (with or without `IsDaemon`) | `cron_created` (human schedule from the expression, `nextFireAt` computed) | `cron_deleted` when its call completes or `MaxIterations` is reached |
| `invoke_subagent`, one per call | `kind: agent`, `description` = Role, `subagentType` = TypeName (neither on an uncertain card, below) | the child's `Stop` hook with `fullyIdle`, a `manage_subagents kill`/`kill_all`, the parent's cancel, or the session's end |

When the agent's own `Stop` hook fires while the prompt is open and Waiting tasks exist, the driver emits `turn_end` (§4), then `waiting {reason: "subagents"}` if any agent task is open, or `"sleep"` (with `durationMs`) for a timer. A shell alone emits no `waiting`: the background-tasks list carries it ("Waiting on 1 shell"), never "Sleeping". `background_tasks` snapshots follow every change.

**Subagent rows.** Each `invoke_subagent` call (agy 1.6.4 takes one flat `{Prompt, Role, TypeName}` per call) becomes one subagent card, keyed `<invokeCallId>/<childConversationId>`. That key is the `parentCallId` of the child's events, so two children never share a transcript.

**Joining a child to its call** (D27 revised): nothing on the wire names a child's call. Result of the PR 3 live smoke on agy 1.6.4: the child's `lastUserInput` hash did not equal the call's `Prompt` hash, so there's no prompt matching and `bwn hook` forwards no prompt data at all (`lastUserInput` never travels). At a child's `SessionStart` (`conversationId ≠ rootConversationId`):
- if exactly one `invoke_subagent` call has no child yet, the child joins it (exact): the card shows Role, TypeName and the prompt;
- if two or more calls are waiting, the child joins the **oldest**, and every call waiting at that moment is marked **uncertain**: its card is a plain "Subagent", with no Role, no TypeName and no prompt (`background_task_started` carries no `description` or `subagentType`);
- a child whose `SessionStart` comes before any call (hooks race ACP) is held, and joins by the same rule when a call arrives (two or more held children make that join uncertain too). A held child alone doesn't hold Waiting.

**What a card shows** (DESIGN amendment under Subagent cards):
- **Header:** "Subagent · <Role>" ("Subagent" alone on an uncertain card). `TypeName` is shown only when it isn't `self`.
- **States:**
  - Running, from the child's `SessionStart` until its `Stop` hook with `fullyIdle`; then **Done**;
  - **Failed** when that `Stop` carries `error` or an error `terminationReason`;
  - **Stopped** on a `manage_subagents` kill, the parent's cancel, or the session's end.
  - It's never Done when `invoke_subagent` itself completes (that happens 0.1 s in, F§4), and it's never "In background".
- **Progress line:** "4 tool calls · Running `npm test`", from the child's hooks. There's no token figure: agy reports none per child. `progress.tokens` becomes optional, and the line drops the unit when it's absent.
- **Tool rows:** the child's tool calls, from ACP (`<child>:call_…` → `parentCallId` = the card key) and from hooks for calls ACP never shows (F§4: `send_message`). Hook and ACP ids join exactly.
- **Done body:**
  - collapsed: the figures ("6 tool calls · 1m 12s");
  - expanded: the prompt (`Prompt` from `rawInput`), the child's tool rows, and one muted line where a result would sit (CPO): "Antigravity doesn't report what subagents write."
  - agy drops child text (#2033), so there's no result text. This is the brief's "only what agy reports" case. **Hooks do fire in subagents** (confirmed live).
- **Permission requests** from children are answered by the same policy (§7).

### 5.1 The hook channel

`config/hooks.json` is generated by Brownie and rewritten every start. It holds a single hook named `brownie`, on `SessionStart`, `PreToolUse`, `PostToolUse`, `PreInvocation`, `PostInvocation` and `Stop` (matcher `*` on the tool events). Its command is `<bwnPath> hook antigravity`.

**`bwn hook antigravity`:**
- reads stdin (capped at 256 KB);
- keeps only `hookEventName`, `conversationId`, `rootConversationId`, `toolCall.{id,name}`, a fixed per-tool allowlist of short args (`CommandLine` truncated to 500 chars, `Role`, `TypeName`, `Action`, `ConversationIds`, `DurationSeconds`, `CronExpression`, `IsDaemon`, `WaitMsBeforeAsync`), `error`, `fullyIdle` and `terminationReason`. Live agy 1.6.4 sends `error` as a string (the PR 3 smoke saw string or absent), not a boolean: `bwn hook` (PR 4) maps a non-empty string to `true` and an empty or absent one to omitted, so `harnessHookPayloadSchema` keeps `error` a boolean. No prompt data travels (§5);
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
- **Crash:** exit with no `turn_end` → the existing `error` path.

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
- **Host runner:** `localRisk: "antigravity-local"` (like `codex-local`). A human acknowledges, as for Codex.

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
  - Each agent's start makes `<gemini-dir>/antigravity-cli/antigravity-oauth-token-unified` a **server link** to the account's file. The agents on the account can read that file and not write it, and the drive refuses a rename over the link. How agy saves a refresh isn't verified.
  - A newer plain file found where the link was is copied back at that agent's next start, and the link is restored and logged as `google.link_restored` (Codex's `syncAccountLink` pattern). The server writes the newer token into the account's file first; until then the other agents on the account read the previous one.
  - Any other credential leaves no such link.
- **Consent note:** the muted hint under the "Sign in with Google" method in Add credential, and the sign-in row's second line in onboarding; not repeated in Sign in again. The text depends on **M3, which is pending with Or** (§16):
  - if a `google` credential is its adder's own: "Only your agents can use this account. Google's terms don't allow sharing one person's plan.";
  - if it stays shared: "Sign in with your own Google account. Google's terms don't allow sharing one person's plan with other people's agents."
- **Name:** the credential's name defaults to the email shown at sign-in, and people can edit it. The email is stored nowhere else.
- **A second sign-in to the same account** lands in the same folder (same key) and replaces the token there. Every agent on the account keeps working through its link.
- **Status check, at sign-in and at every start:** `agy login --status` with `HOME=<account folder>` and the FORCE_FILE env must exit 0, and the agent's link must resolve to the account's file. A failure at sign-in is "Sign-in didn't complete. Try again."; at a start it's the lost-sign-in state ("Antigravity credential {name} needs you to sign in again."). So an agy bump that renames the token file fails loudly, never as a silently signed-out agent.
- **Why a file link and not a folder link** (the CPO's preference, conditional): agy's per-account folder (`antigravity-cli/`) also holds each agent's `settings.json` (its deny rules) and its conversations, so linking the folder would mix agents.
- **Lost sign-in:** a sign-in refusal (§6) marks the account lost, and its agents get the existing lost-sign-in notice and Inbox item.

## 9. Sessions: main, Empty and From main

- **Main:** `session/new {cwd, mcpServers}`; restarts use `session/resume {sessionId, cwd, mcpServers}`. Resume doesn't replay (F§8). On a resume failure (§6), the existing Start over applies.
- **Empty:** `session/new`.
- **From main:** `session/fork {sessionId: <main's>, cwd, mcpServers, _meta: {jetbrains: {air: {fork: {messageId}}}}}`.
  - `messageId` is the last `messageId` of the source's **last completed turn**. The driver records it on `turn_end`, and the server stores it with the agent's harness session.
  - `ForkPoint` gains `{ sessionId: string; messageId: string }`, opening the union to ACP.
  - `contextTokens` and `contextWindow` come from the source's last `usage_update` (`used`, `size`).
- **`mcpServers` are passed on every new, resume, load and fork.** agy keeps them per session and doesn't save them (F§8).
  - Stdio entries `{name, command, args, env}` and HTTP entries `{type: "http", name, url, headers}`.
  - Brownie's own MCP server goes as HTTP with its bearer header.
  - SSE isn't offered: a server that's SSE-only is a `configIssues` entry ("Antigravity can't use SSE MCP servers. Use a command (stdio) or a Streamable HTTP URL."). A server with neither a command nor a URL is one too ("Antigravity needs a command (stdio) or a Streamable HTTP URL.").
  - Secrets referenced by a stdio server are wrapped with `bwn run`, as for Codex.
  - An HTTP server whose headers reference a granted secret is left out with `MCP_SECRET_MSG.remote` and posted in the start's MCP notice, the same as Codex (R1, PR 4). It is not a new gap: an HTTP header can't go through `bwn run`.
  - A server that uses a `${NAME}` that isn't one of the agent's env variables or granted secrets is left out with "It uses ${NAME}, which isn't one of this agent's env variables or secrets." (CPO).
- **`session/load`** is used only by the fake's tests, never by a start. Brownie's own history is the record.

## 10. Models, efforts and usage

- **Models:**
  - `models(credential)` runs `agy acp` once per credential (cached for 10 min) in a **throwaway gemini dir** (the credential's env or token link; the dir is deleted afterwards, so no empty session lands in any agent's history), using `initialize` → `session/new` → `session/close` with no prompt and no tokens spent.
  - It lists `configOptions.model.options` (families, for example `gemini-helium`), and `efforts` = `thought_level.options` (`low`, `medium`, `high`, `xhigh`).
  - Before the list arrives, the picker shows the unset "Antigravity default" (§16 S11).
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
  - `HarnessMeta.permissionsFile` gains `"antigravity.json"`: Brownie's own deny-rule file, which the start translates into agy's `antigravity-cli/settings.json` (as `codex.toml` becomes `config.toml`). Reusing the name `settings.json` would make it parse with Claude's schema;
  - `binary.name` / `imageLabel` unions;
  - `ForkPoint`;
  - the MCP tool-call id keys in `mcp/server.ts`: agy calls MCP through `call_mcp_tool`, with `ServerName` and `ToolName` in args;
  - the drive layout regex (`.agy-home(-…)?/(AGENTS.md|antigravity-cli/settings.json|config/hooks.json)` generated and read-only);
  - runner `CHECK_ORDER` (an `agy` binary check);
  - credential kinds plus the DB check;
  - `credentials_google_shape`.
- **Server branches:** `session-service.ts`, `start-over.ts`, `credential-service.ts`, `routes/profiles.ts`, `runners/move.ts` and `runners-service.ts` gain an antigravity arm (these are `if` chains and `Record` maps; PR 1 lists every site).
- **Chief of Staff:** its harness choice lists all three. The `"claude"` fallbacks that pick a harness for a new agent become "the org's default harness": the first with a usable credential, in the order Claude, Codex, Antigravity (CPO). `app.ts`'s `SIGN_IN_HARNESS` stays Claude: it is Claude's token sign-in.
- **Web:** the logo, the harness picker, onboarding connect and meet (Antigravity's sign-in and key), profiles, cross-harness spawn, the consent note, config fields and scope, run settings, the add-credential form (Google sign-in and Gemini API key), and the Antigravity permissions form. Design goes to the designer.
- **Docs:** `apps/docs/.../harnesses/antigravity.md`: sign-in, keys, deny rules, what Waiting and subagent rows show (no child text), the refused repo customizations, and the undocumented env vars it relies on.
- **No "Preview" label and no "Untested · beta" badge anywhere on Antigravity, the Google sign-in included.** This is Or's decision of 2026-12-24 and an explicit exception to DESIGN's Untested badge: "Don't do 'preview' - assume it's tested, and if we have a problem, we will open an issue and fix it later."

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

## 16. Design review (2026-12-24)

The designer's review of fce457a. Product rulings are the CPO's, and copy is final unless marked pending. The DESIGN.md amendments go in the UI PR (PR 7).

- **M1, the turn model:** §4 and §5. Brownie's turn ends at the agent's own `Stop` hook when Waiting tasks are open, and a wake-up is a self-started turn with an `origin`. Status follows Claude's precedence, so DESIGN needs no change for status.
- **M2, subagent cards:** §5.
  - There's one card per `invoke_subagent` call (revised from "per `Subagents[]` entry": agy 1.6.4 takes one flat input per call, §5), keyed `<invokeCallId>/<childConversationId>`.
  - Child-to-entry matching uses the prompt hash, with a fallback.
  - The states come from the child's hooks, and the progress line drops tokens.
  - The Done body shows figures plus the no-text line.
  - The header leaves out `self`.
  - DESIGN amendment under Subagent cards: a harness that reports no subagent text or tokens shows figures and tool rows, plus the one-line note.
- **M3, who can use a Google sign-in: pending with Or.** The CPO recommends that a `google` credential be usable only by its adder's agents (pickers hide it from others; onboarding never offers it as the team's account), with API keys staying shared. Build everything else now. The **credential owner and the picker filter are a separable task** in PR 5 and PR 7: `credentials.created_by` is the owner, and the filter applies to `kind = 'google'`. It lands or is dropped on Or's answer.
- **M4:** no badge (Or), see §11.
- **M5, picker:** DESIGN amendment to Choice cards: with three or more options the cards stack in one column (full width, same anatomy), and they go 3-up only when each card gets at least 11rem. Never 2 + 1.
- **M6, lost sign-in per kind:** the server's lost-sign-in notice, Inbox item and push become per credential kind (the id is `<kind>_sign_in_lost`; ChatGPT's copy is unchanged), with the same deep link to Settings › Credentials. Google copy (CPO): "Google sign-in for {name} expired"; "{N} agents can't run Antigravity until you sign in again." (with a 1-agent form, as in the Codex string); push: "Google sign-in expired".
- **M7, the token link in Files:** `.agy-home*/antigravity-cli/antigravity-oauth-token-unified` is listed with Codex's `auth.json` as a credential file. Files shows "This file holds a credential and is never shown." Add it to §11's drive layout.
- **M8, no rate-limit line:** a harness with `rateLimitSignals: false` shows no `RateLimitLine` in Settings › Credentials. In Usage's Rate limit column it shows "—", labelled "Not reported". A refusal that pauses the credential still shows the usual "Rate-limited until 14:30".
- **S2, Google sign-in panel:** reuse Claude's `SignInPanel`: "Open sign-in page" with Copy link, then the code field, then the host's primary.
  - agy's `--no-browser` redirect is `https://antigravity.google/oauth-callback`, a Google-hosted page (found 2026-12-24), and agy's prompt accepts "the authorization code (or full callback URL)". So the field is **"Code or address"**, with "After you sign in, copy the code, or the whole address if the page doesn't load."
  - Brownie's attempt lifetime is the same as Claude's sign-in (the PTY is killed then). Expired: "The sign-in expired. Start it again." Error: "Paste the code or the address." Duplicate account: "This Google account is already added as {name}."
  - "Signed in as <email>" shows once, in the success outcome.
  - The row uses the Antigravity mark, never Google's "G".
- **S3, `google` rows:** the kind label is "Google account". The ⋯ menu has Sign in again and no Replace. Lost shows "Expired · sign in again". **Verify** runs `agy login --status` against the account folder: exit 0 = ok; otherwise the account is lost.
- **S4, Gemini key:** the method order is Sign in with Google (preselected), then "Paste an API key" with the hint "From Google AI Studio". The field is masked with the reveal eye. A key not starting with `AIza` gets the soft warning "This doesn't look like a Gemini API key." (never blocking).
- **S5, the permissions form:** built like Codex's Forbidden commands.
  - Note: "Antigravity runs without approval prompts. Its limits are its container and the rules below." Host: "Here its only limit is the deny rules below."
  - Actions, each in plain words with its id: Run a command · `command`; Read a file · `read_file`; Write a file · `write_file`; Read a URL · `read_url`; Open a page in the browser · `execute_url` (the browser subagent opening or redirecting to a page on a domain); Download a URL · `download_url`; Use an MCP tool · `mcp`.
  - **How targets match** (permissions docs):
    - `command`: by token prefix (`git push` blocks `git push --force`), or `regex:` with each whitespace token anchored;
    - `read_file` / `write_file`: an absolute path, or one relative to the workspace, matching that file or everything under that folder. **No globs**; `*` means everything;
    - URL actions: a domain and its subdomains;
    - `mcp`: `server/tool` or `server/*`.
  - Help line: "A command rule blocks commands that start with the target; start with regex: for a pattern. A guard against mistakes, not a security boundary." Agent refusal: "Deny rules can only be removed by a human." The error strings are as the designer proposed.
  - A read-only "Built in · 2" group lists `command(agy logout)` and `command(agy login)`. The `bwn run` twins stay hidden.
- **S6, spawn and Host:** `localRisk: "antigravity-local"`. `consentNote` gains Antigravity (CPO): "They run on Antigravity, with no approval prompts. Its limits are its container and the profile's deny rules." Host: "They run on Antigravity on the host, with no approval prompts. Their only limits are the profile's deny rules." SSH runner (CPO, PR 6 review): "They run on Antigravity on {runner} as {user}, with no approval prompts. Their only limits are the profile's deny rules."
- **S7:** §5 (shells aren't "Sleeping"; `DurationSeconds` is a sleep with `durationMs`; only `CronExpression` makes a cron).
- **S9, refusals:** the error row and header show Brownie's sentence without agy's "⚠"; agy's text is in Show details, as untrusted text. Out of quota links to the credential (`?credential=`). A 429 with no reset time pauses the credential with the existing inexact pause (`rateLimitExact: false`), and the badge reads "retrying at …".
- **S10:** §3.1 (CPO copy).
- **S11, models:** until the per-credential list arrives, the picker shows the unset "Antigravity default" item; there's no static family, since a key and an account list different families. Options are labelled with ACP's `name`. A saved model the credential doesn't offer gets the warning "Not offered by credential {name}."
- **S12, runner checks:** an Antigravity row ("Antigravity isn't installed for {user}." / "Agents here can't use Antigravity."). The rule for three harnesses: a warning while any other harness is installed, failed when none is.
- **C1-C6:**
  - C1: the logo from Lobe Icons' `antigravity.svg` (MIT, monochrome, `currentColor`), pinned, with harness-logos/README updated;
  - C3: onboarding's team account (`ACCOUNT_OF.antigravity = "Google"`) waits on M3;
  - C4: `origin` on pushed turns (§4);
  - C5 and C6: the UI PR's call;
  - C2: the Meet step's Select predates T-23 and is left as is.
- **The popover action (§4, CPO):** "Stop all background work", with the muted line "Stops its subagents, commands and timers, including servers it started." It's one click, like Stop (see S5's notes). Failure line (CPO): "Couldn't stop background work. Try again."
- **S5, per-action placeholders and help** (designer; copy approved by the CPO):
  - placeholders: `command` → `git push`; `read_file` → `~/.ssh` (expanded per runner at start, below); `write_file` → `.github/workflows`; URL actions → `example.com`; `mcp` → `github/delete_repo`. agy's docs promise only absolute or workspace-relative paths (no `~`, no globs).
  - help lines, each ending "A guard against mistakes, not a security boundary.":
    - command: "Blocks commands that start with this; start with regex: for a pattern.";
    - files: "Blocks this file, or everything in this folder. ~/ is the agent's home on its runner.";
    - URLs: "Blocks this domain and its subdomains.";
    - mcp: "Blocks this tool; use server/* for all of a server's tools."
  - A file target with `*` anywhere but standing alone gets the error "Use a folder path, not a glob." The policy refuses it too.
  - **`~/` is expanded by Brownie at each start** (CPO intent; agy's `~` handling isn't documented, so we don't rely on it). The rule is stored as typed (`read_file(~/.ssh)`). `prepareWorkspace` writes it into `settings.json` with a leading `~/` replaced by that runner's home for the process (Docker `/home/agent`, Host the host user's home). On an ssh-host it becomes two rules, one for the process HOME (`<ssh user home>/.brownie/homes/<ref>`) and one for the ssh user's real home, because a typed `~/.ssh` means the real keys and a deny rule fails closed (TL, PR 6). That way a typed `~/.ssh` matches on every runner, and moving the agent to another runner stays correct. Any other `~` (like `~user`) is refused in the form and by the policy (CPO): "Use ~/ or an absolute path." The rows and the live preview show the rule as typed (`read_file(~/.ssh)`), never the expanded path.
  - **The popover action is one click, no confirm** (the designer, matching Stop). It shows "Stopping…" with a spinner, and a failure is a crimson line in the popover.
  - All S5 copy is approved by the CPO.

## 17. Settled while planning (2026-12-24)

The plan (`docs/superpowers/plans/2026-12-24-antigravity.md`, "Spec points this plan settles") settles these, and they override earlier text:
- **Events:** `turn_end` plus `usage` (Brownie's names). `turn_end` gains `cutId` and `context`, and the fork cut is read from Brownie's own event log (`lastForkCut`), never from agy's files.
- **Where the token is born:** `agy login` runs where Codex's sign-in runs (a throwaway container, or the host's tmp HOME). The server then copies the token file's bytes, opaque, never parsed or logged, into `/accounts/antigravity/<key>/.gemini/<AGY_TOKEN_FILE>`, as Codex moves `auth.json`. After that, it lives only in agy's file and the agents' links.
- **Status at start** (approved by the CPO as the safeguard): the start checks that the account's token file exists and that the agent's link resolves (a lost sign-in fails the start), and the driver maps agy's `-32000 Authentication required` on `session/new` or resume to the sign-in-again state. Both fail loudly. `agy login --status` runs at sign-in and on Verify, in a throwaway. Running it before every start would need agy on the server.
- **Resume:** `-32603` is retried once in the same process (`AcpProfile.retryResume`); after that it's unrecoverable, and Start over applies.
- **Which `Stop` ends a turn:** a `Stop` hook whose `conversationId` equals its `rootConversationId`.
- **Per-session MCP servers:** `AgentRuntimeSpec.sessionMcpServers` (new). Header values keep `${VAR}`, and the driver fills them in from the env when it sends them.
- **Stop all background work:** the interrupt route lets it through (instead of 409 `no_open_turn`) when background tasks are open on a harness without `stop_task`.
- **Image pin:** two files, `agy-version` (`1.6.4`) and `agy-build` (Google's build id, needed by the download URL).
- **D7 on Docker (D38, PR 4):** the home is scrubbed, with one notice per removed file; a joined start checks and refuses instead; Host refuses (§3.1).
- **HTTP MCP headers with secrets (R1):** left out with `MCP_SECRET_MSG.remote`, as Codex does (§9).
