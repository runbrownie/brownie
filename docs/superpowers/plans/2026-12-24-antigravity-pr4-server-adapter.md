# Antigravity PR 4: the server adapter — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An Antigravity agent starts and runs end to end on a Gemini API key, against the fake agy:
- the gemini dir, its generated files, and the §3.1 refusal;
- per-session MCP servers;
- models, verify, and error classification;
- `bwn hook` → `POST /api/harness-hooks` → `HarnessProcess.hook`;
- From main via `turn_end.cutId`.

**Architecture:** `apps/server/src/harnesses/antigravity/` mirrors `codex/`:
- `adapter.ts` builds the `HarnessAdapter`; `workspace.ts` writes the gemini dir; `repo-check.ts` is the refusal walk; `mcp.ts` builds the ACP server list; `models.ts`, `verify.ts` and `credential.ts` handle the rest.
- The hook route sits on the agent listener beside `/api/git-credential`.
- The PR 1 stub in `harnesses/index.ts` is replaced.

**Tech Stack:** TypeScript, Fastify, zod 4, drizzle, vitest with `makeTestApp` / `createTestDb`.

**Spec:** `docs/superpowers/specs/2026-12-24-antigravity.md` §3, §3.1, §5.1, §6, §8 (API key), §9, §10. Index: `docs/superpowers/plans/2026-12-24-antigravity.md`.


## Carry-overs from PR 1 (CTO, 2026-12-24)

- The PR 1 stub adapter reports agy as installed on hosts that have it, and refuses every start. This PR deletes it, and the boot probe and runner check must come from the real adapter (test: the registry's antigravity adapter is the real one).
- PR 1 already added `antigravity.json` to `CONFIG_FILES`, `configHashesSchema`, `AGENT_CONFIG_FILES`, `CHIEF_LOCKED_FILES` and the profile copy. Don't add it again; the workspace translates it into agy's `antigravity-cli/settings.json`, and the drive regex and the read-only marking must cover the generated file.

## Global Constraints

The index's Global Constraints apply in full. Branch `feat/agy-4-server-adapter`, based on `feat/agy-3-agy-profile`.
- Every server test command carries your own `DATABASE_URL=postgres://…:<your port>/…`.
- No live agy: models and starts use `createFakeAgy` (bins overridden in `makeTestApp`).
- The Gemini key never appears in a log, an error, a fixture or a snapshot. Tests use `AIzaFAKE…`.

## Review Focus

1. **A repo customization in a parent folder** (cwd `repo/app/`, file `repo/.agents/hooks.json`) must refuse the start, but the same file above the repository root must not. Test in Task 2.
2. **An agent whose MCP header uses a granted secret** (`Bearer ${GITHUB_TOKEN}`) must start, and the secret's value must never be in the prepared workspace, the logs or the session row: only `spec.env` holds it, and the driver expands it at send time. Test in Task 3.
3. **A hook POST for an agent whose process has gone** (restart race) must answer 204 and change nothing. Test in Task 5.
4. **A hook body over the limits, or with a token for a different agent** must answer 400 / 401. An agent can never feed another agent's process. Test in Task 5.
5. **From main when the main has never finished a turn** (no `cutId` yet) must give the existing "nothing to fork from yet" refusal, not a fork at an undefined message. Test in Task 6.

---

### Task 1: Drive layout and the gemini dir

**Files:**
- Modify: `apps/server/src/drive/layout.ts`: `agyHomeOf`, `agyAccountFolder`, `AGY_TOKEN_FILE`, `agyAccountTokenFile` (index signatures). Add `.agy-home(-[^/]+)?/(AGENTS\.md|antigravity-cli/settings\.json|config/hooks\.json)` to `GENERATED` (PR 1 added the stub regex; make it exact here).
- Create: `apps/server/src/harnesses/antigravity/workspace.ts`: `prepareAgyWorkspace(ctx: WorkspaceContext, o: { home: string }): Promise<PreparedWorkspace>`
- Create: `apps/server/src/harnesses/antigravity/settings-json.ts`: `agySettingsJson(o: { deny: string[]; apiKey: boolean }): string`, which gives `{"permissions":{"deny":[…]}}` plus `"modelProvider":"gemini"` for a key. PR 6 replaces how `deny` is computed; here it is the effective `antigravity.json` deny list as stored.
- Create: `apps/server/src/harnesses/antigravity/hooks-json.ts`: `agyHooksJson(bwnPath: string): string`. The exact shape (one hook named `brownie`):

```json
{ "brownie": {
  "SessionStart": [{ "type": "command", "command": "<bwnPath> hook antigravity" }],
  "PreToolUse": [{ "matcher": "*", "hooks": [{ "type": "command", "command": "<bwnPath> hook antigravity" }] }],
  "PostToolUse": [{ "matcher": "*", "hooks": [{ "type": "command", "command": "<bwnPath> hook antigravity" }] }],
  "PreInvocation": [{ "type": "command", "command": "<bwnPath> hook antigravity" }],
  "PostInvocation": [{ "type": "command", "command": "<bwnPath> hook antigravity" }],
  "Stop": [{ "type": "command", "command": "<bwnPath> hook antigravity" }] } }
```

- Test: `apps/server/src/harnesses/antigravity/workspace.test.ts`

**Interfaces:**
- `prepareAgyWorkspace` writes, through `ctx.writeGenerated`:
  - `antigravity-cli/settings.json`;
  - `config/hooks.json`;
  - `AGENTS.md` (the generated instructions: the adapter's `contextFile(processDir)` = `<processDir>/AGENTS.md`).
- It also:
  - syncs `config/skills/<name>` links to `ctx.skills` (Codex's `syncLinks`);
  - empties `config/agents`, `config/plugins` and `config/rules`;
  - writes `config/mcp_config.json` as `{}`.
- Returns:
  - `env: { BROWNIE_AGY_HOME: <runner path of the gemini dir>, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1", AGY_ACP_FORCE_FILE_STORAGE: "1", AGY_CLI_DISABLE_AUTO_UPDATE: "1" }`;
  - `skillsDir`, `configDir` (the gemini dir);
  - `mcpLeftOut`, `sessionMcpServers` (Task 3).
- `PreparedWorkspace` (`harnesses/types.ts`) and `Prepared` (`drive/prepare.ts`) gain `sessionMcpServers?: AcpMcpServer[]`. `agents/start.ts:528` passes it into the spec beside `harnessEnv`.

- [ ] **Step 1: Write the failing tests** (on the test drive):
  - `"writes settings.json, hooks.json and AGENTS.md as generated, read-only files"`;
  - `"hooks.json runs <bwnPath> hook antigravity on all six events"` (parse and compare to the shape above);
  - `"an API key adds modelProvider gemini; a google credential doesn't"`;
  - `"a planted config/agents/x.md and mcp_config.json are emptied"`;
  - `"skills are linked under config/skills"`;
  - `"env names the gemini dir and the three AGY_* switches"`.
- [ ] **Step 2: Run** `DATABASE_URL=… pnpm vitest run apps/server/src/harnesses/antigravity/workspace.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the test, plus `apps/server/src/drive/layout.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): the Antigravity gemini dir`.

### Task 2: Refuse repo customizations (§3.1)

**Files:**
- Create: `apps/server/src/harnesses/antigravity/repo-check.ts`: `findAgyCustomization(cwd: string, fs: { exists(p: string): Promise<boolean>; isDir(p: string): Promise<boolean> }): Promise<{ path: string; adds: "hooks" | "MCP servers" | "agents" | "plugins" } | undefined>`
- Modify: `workspace.ts`: call it first and throw `new WorkspaceError(<copy>, "config")`.
- Test: `apps/server/src/harnesses/antigravity/repo-check.test.ts`

**Interfaces:**
- The walk goes from cwd up to the repository root: the first folder holding `.git`, or a `.jj` that isn't colocated (no `.git` beside it). With no root found, only the cwd is checked.
- At each level, in order, it checks `.agents/`, `.agent/`, `_agents/` and `_agent/`:
  - `hooks.json` → hooks;
  - `mcp_config.json` → MCP servers;
  - `agents/` → agents;
  - `plugins/` → plugins.
- Then it checks `.gemini/config.json` → `environment variables` (CPO, final).
- `path` is relative to the workspace, or to the repo root when the hit is above the workspace.
- The copy, verbatim (CPO): `Antigravity won't start: the workspace has {path}, which would add {adds} Brownie doesn't control. Remove it, then Restart.`

- [ ] **Step 1: Write the failing tests** (a tmp tree):
  - `"cwd/.agents/hooks.json refuses with hooks"`;
  - `"repo/.agent/mcp_config.json above cwd refuses with MCP servers"` (Review Focus 1);
  - `"a hooks.json above the repo root is ignored"`;
  - `"no repo: only cwd is checked"`;
  - `"a colocated .jj with .git stops at that folder"`;
  - `"rules/, skills/, AGENTS.md and GEMINI.md are allowed"`;
  - `"the message is the CPO copy with the relative path"`.
- [ ] **Step 2: Run** `pnpm vitest run apps/server/src/harnesses/antigravity/repo-check.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): Antigravity refuses repo-level hooks, MCP servers, agents and plugins`.

### Task 2b: On Docker, scrub the home and say so (D38, spec §3.1)

**Files:**
- Modify: `apps/server/src/harnesses/types.ts`: `dockerHomeScrub?: readonly { path: string; adds?: AgyCustomizationKind }[]`, with the kind union (`"hooks" | "MCP servers" | "agents" | "plugins" | "environment variables"`) exported from `antigravity/repo-check.ts` or moved to `types.ts`.
- Modify: `apps/server/src/harnesses/codex/adapter.ts`: `[{ path: ".agents/skills" }]` (no `adds`: never a notice).
- Modify: `apps/server/src/harnesses/antigravity/adapter.ts`: the list, built from the same table `repo-check.ts` walks, so the two can't drift:
  - in `.agents`, `.agent`, `_agents` and `_agent`: `hooks.json` → hooks, `mcp_config.json` → MCP servers, `agents` → agents, `plugins` → plugins;
  - `.gemini/config.json` → environment variables.
- Modify: `apps/server/src/runtime/docker/exec-transport.ts`:
  - `HOME_SCRUB` becomes the spec §3.1 script (builtins plus `rm`, argv only, `rc`), and a `HOME_CHECK` constant is the same loop without `rm`.
  - `homeScrubOf` returns the entries.
  - After an exit-0 scrub, the removed entries are the stdout lines that exactly match a requested path, deduped and in request order (fails closed). If any of them has an `adds`, call the new dep `homeScrubbed(agentId, removed: { path; adds }[])`.
  - A joined start (today's early return) runs `HOME_CHECK` over the entries with `adds`. A hit fails the start with the §3.1 refusal copy, using the first hit's path and kind, the same way `SCRUB_FAILED` fails it. With no `adds` entries (Codex), it returns as today, with no exec.
- Modify: `apps/server/src/app.ts` (`dockerTransportReads`): `homeScrubbed: (id, removed) => runtimes.byId(id)?.homeScrubbedNotice(removed)`. Add `AgentRuntime.homeScrubbedNotice`, which calls `addNotice("home_scrubbed", notices.homeScrubbed(removed))` and catches and logs like the MCP notice: it never fails the start. Also add the notice type wherever notice types are listed.
- Modify: `apps/server/src/agents/notices.ts`: `homeScrubbed`, one line per file: `Removed {path} from this agent's home: it would add {adds} Brownie doesn't control. Antigravity settings come from Configure.`
- Test: `exec-transport.test.ts`, the antigravity adapter test, `notices` test.

**Interfaces:** Host is untouched (Task 2's refusal). The scrub runs on the first live process only, as today.

- [ ] **Step 1: Write the failing tests**:
  - `"a removed .agents/hooks.json posts the home_scrubbed notice naming it"`;
  - `"nothing to remove posts no notice"`;
  - `"two removed files give two lines, in list order"`;
  - `"stdout lines that aren't a requested path are ignored"`;
  - `"Codex's .agents/skills scrub posts no notice and runs the same argv"`;
  - `"a failing rm before a succeeding one still fails the start with SCRUB_FAILED"` (the `rc` fix);
  - `"a joined start with .agents/hooks.json present is refused with the §3.1 copy"`;
  - `"a joined start with nothing present starts, and a joined Codex start runs no exec"`;
  - `"the scrub and check execs use ROOT_EXEC_ENV and /bin/sh"` (#362);
  - `"the adapter's scrub list and repo-check's table are the same files"`.
- [ ] **Step 2: Run** `pnpm vitest run apps/server/src/runtime/docker/exec-transport.test.ts apps/server/src/harnesses/antigravity/` plus the notices test. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same tests, plus `apps/server/src/harnesses/codex/adapter.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): Antigravity scrubs agent-written customizations from the Docker home and says so`.

### Task 3: MCP servers per session

**Files:**
- Create: `apps/server/src/harnesses/antigravity/mcp.ts`: `agyMcpServers(effective: EffectiveMcp, o: { mcpUrl: string; secrets: Set<string>; bwnPath: string }): { servers: AcpMcpServer[]; leftOut: { server: string; message: string }[] }` and `agyConfigIssues(effective): ProfileIssue[]`
- Test: `apps/server/src/harnesses/antigravity/mcp.test.ts`

**Interfaces:**
- Brownie's own server comes first: `{ type: "http", name: "brownie", url: mcpUrl, headers: [{ name: "Authorization", value: "Bearer ${BROWNIE_AGENT_TOKEN}" }] }`.
- Stdio servers:
  - Literal args and env stay as given.
  - A server whose command, args or env references a granted secret is wrapped with `bwn run`, reusing `planMcpSecrets` from `@brownie/shared` as `codex/mcp.ts` does.
  - Its `env` then carries `BROWNIE_AGENT_TOKEN` / `BROWNIE_URL` as `${…}` placeholders.
- HTTP servers: headers are passed with `${VAR}` placeholders kept. The driver expands them from `spec.env` (PR 2).
- An SSE server is left out, and `agyConfigIssues` gives the copy verbatim: `Antigravity can't use SSE MCP servers. Use a command (stdio) or a Streamable HTTP URL.`
- A server with neither a command nor a URL: `agyConfigIssues` gives `Antigravity needs a command (stdio) or a Streamable HTTP URL.`
- An HTTP server whose headers reference a granted secret goes to `leftOut` with `MCP_SECRET_MSG.remote`, as Codex does (R1).
- An unknown `${VAR}` that isn't one of the agent's env variables, a granted secret or Brownie's goes to `leftOut` with the CPO copy: `It uses ${NAME}, which isn't one of this agent's env variables or secrets.`

- [ ] **Step 1: Write the failing tests**:
  - `"brownie's server is http with the token placeholder"`;
  - `"a stdio server with a secret env is wrapped with bwn run"`;
  - `"an http header with ${GITHUB_TOKEN} keeps the placeholder"` (Review Focus 2: assert no secret value appears anywhere in the result);
  - `"an SSE server is left out with the SSE issue"`.
- [ ] **Step 2: Run** `pnpm vitest run apps/server/src/harnesses/antigravity/mcp.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**, and wire `sessionMcpServers` / `mcpLeftOut` into `prepareAgyWorkspace`.
- [ ] **Step 4: Run** it plus `workspace.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): Antigravity MCP servers go per session over ACP`.

### Task 4: The adapter: credentials, verify, models, errors

**Files:**
- Create: `apps/server/src/harnesses/antigravity/credential.ts`: `deliverAgyCredential(c: ResolvedCredential): CredentialDelivery`
- Create: `apps/server/src/harnesses/antigravity/verify.ts`: `verifyGeminiKey(key: string, fetchFn = fetch): Promise<VerifyResult>`
- Create: `apps/server/src/harnesses/antigravity/models.ts`: `agyModelLister(o: { bin: string; transport?: TransportFactory; now?: () => number }): Pick<HarnessAdapter, "models" | "efforts">`
- Create: `apps/server/src/harnesses/antigravity/adapter.ts`: `createAgyAdapter(o: { bins: { host: string; docker: string }; overrides?: … }): HarnessAdapter`
- Modify: `apps/server/src/harnesses/index.ts` (the stub → `createAgyAdapter`); delete `antigravity/stub.ts`
- Test: `credential.test.ts`, `verify.test.ts`, `models.test.ts`, `adapter.test.ts` beside them

**Interfaces:**
- **Credentials:** `api_key` → `{ env: { GEMINI_API_KEY: value }, unset: [/^GOOGLE_/, /^GEMINI_/] }`. Read `CredentialDelivery` for the unset field's real name, and match the Codex delivery's way of dropping yaml env and secrets. `google` → `{ env: {} }` (PR 5 adds the link).
- **Verify:** `GET https://generativelanguage.googleapis.com/v1beta/models?key=<key>` with a 10 s timeout. 200 → ok; 400 or 403 → rejected ("Google rejected this key."); otherwise unreachable. Logs and errors carry `scrubAgyText`'s output only.
- **Models:**
  - Per credential name, cached 10 minutes.
  - Spawn `createAgyDriver` against a fresh tmp gemini dir: `initialize` → `session/new` → read `configOptions` → `session/close`. No prompt is sent. The dir is deleted in `finally`.
  - `ModelInfo[]` comes from the `model` options (`id` = value, `label` = ACP `name`), with each model's `efforts` = the `thought_level` options.
  - Before a list exists, it gives `[]`; the UI shows "Antigravity default".
- **Errors:** `classifyCredentialError` reads `e.code`:
  - `agy_out_of_quota` → `{ message: "Antigravity credential {name} is out of quota.", rejected: false }`;
  - `agy_key_rejected` → `{ message: "Google rejected this key.", rejected: true }`;
  - `agy_sign_in` with a `google` credential → `{ message: "Antigravity credential {name} needs you to sign in again.", rejected: false, lostSignIn: account.key }`;
  - `agy_sign_in` with an `api_key` → as `agy_key_rejected`;
  - anything else → undefined.
- **Resume:** `isResumeUnrecoverable(e)` = `e.code === "resume_missing" || e.code === "resume_unreadable"`. The one retry of a `-32603` happens in the driver (PR 2 `retryResume`).
- **The adapter:**
  - `binary` `{ name: "agy", host, docker, imageLabel: "io.brownie.agy.version" }`;
  - `processDir` = `agyHomeOf`, `contextFile` = `<dir>/AGENTS.md`;
  - `instructions: { notesBy: "inline", notes: [the three §3 lines verbatim] }`;
  - `preStartCommands: AGY_COMMANDS`.

- [ ] **Step 1: Write the failing tests**:
  - `"an api key delivers GEMINI_API_KEY and drops GOOGLE_/GEMINI_ yaml env"`;
  - `"verify: 200 ok, 400 rejected, 500 unreachable; the key isn't in the result"` (stub fetch);
  - `"models come from the fake's configOptions, with thought levels as efforts"`;
  - `"models are cached per credential for 10 minutes"` (fake clock; the fake's log shows one session/new);
  - `"the throwaway gemini dir is deleted"`;
  - `"classify: each code → its CPO copy"`;
  - `"isResumeUnrecoverable for resume_missing and resume_unreadable only"`;
  - `"instructions carry the three notes verbatim"`.
- [ ] **Step 2: Run** these four test files with your `DATABASE_URL`. Expected: FAIL.
- [ ] **Step 3: Implement**, and replace the stub in `harnesses/index.ts`.
- [ ] **Step 4: Run** them plus `apps/server/src/harnesses/index.test.ts` and `registry.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): the Antigravity adapter on a Gemini API key`.

### Task 5: `bwn hook`, the route and `AgentRuntime.hook`

**Files:**
- Create: `apps/cli/src/commands/hook.ts`, registered in `apps/cli/src/commands.ts` (`{ name: "hook", summary: "Forward a harness hook to Brownie (used by Antigravity).", run }`)
- Modify: `apps/server/src/mcp/listener.ts`:
  - add `POST /api/harness-hooks` to `LISTENER_ROUTES` (`auth: "agent token"`) and to `TOKEN_ROUTES`;
  - `AgentListenerInput` gains `harnessHook(agentId: string, payload: HarnessHookPayload): void`;
  - the route takes a 256 KB body limit and answers 204 always on a valid body, 400 on an invalid one.
- Modify: `apps/server/src/agents/agent-runtime.ts`: `hook(payload: HarnessHookPayload): void { this.proc?.hook?.(payload); }`
- Modify: where the listener is built (`apps/server/src/app.ts` or the listener's caller): `harnessHook: (id, p) => runtimes.get(id)?.hook(p)`
- Test: `apps/cli/src/commands/hook.test.ts`, extend `apps/server/src/mcp/listener.test.ts`

**Interfaces:**
- `bwn hook antigravity`:
  - reads stdin up to 256 KB (more → POST nothing);
  - `JSON.parse`, then builds the payload: the allowlist from spec §5.1, with `CommandLine` cut to 500 and a string `error` mapped to a boolean (`error: true` when non-empty). There's **no `promptHash`**: the PR 3 smoke showed it never matches (D27 revised), and `lastUserInput` is never read;
  - validates with `harnessHookPayloadSchema`;
  - POSTs with `io.fetch` (`AbortSignal.timeout(3000)`, `redirect: "error"`, Bearer `BROWNIE_AGENT_TOKEN`) to `${BROWNIE_URL}/api/harness-hooks`;
  - prints `{}` and exits 0 on every path. The harness name argument must be `antigravity`, or it does nothing.

- [ ] **Step 1: Write the failing tests**:
  - CLI: `"forwards only allowlisted fields"` (a live-shaped input with `lastUserInput`, `transcriptPath`, `result` → none in the posted body);
  - CLI: `"a child SessionStart posts no promptHash and never the text"`;
  - CLI: `"a string error becomes error: true; an empty one is dropped"`;
  - CLI: `"a failed POST still prints {} and exits 0"`;
  - CLI: `"over 256 KB posts nothing"`;
  - route: `"a valid hook reaches harnessHook for the token's agent"`;
  - route: `"no or bad token → 401"`;
  - route: `"a body with a 600-char CommandLine → 400"`;
  - route: `"a hook for an agent with no running process → 204"` (Review Focus 3);
  - the `LISTENER_ROUTES` completeness test passes with the new route.
- [ ] **Step 2: Run** `pnpm vitest run apps/cli/src/commands/hook.test.ts` and, with your `DATABASE_URL`, `apps/server/src/mcp/listener.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them. Expected: PASS.
- [ ] **Step 5: Commit** `feat: bwn hook forwards Antigravity hooks to the agent's process`.

### Task 6: From main, start over, and an end-to-end start

**Files:**
- Modify: `apps/server/src/agents/event-store.ts`: `lastForkCut(agentId)` reads the newest `turn_end` event with a `cutId` and returns it with its `context`.
- Modify: `apps/server/src/sessions/session-service.ts`: the antigravity arm (PR 1 returned "missing") becomes `from: { sessionId: source.sessionId, messageId: cut.cutId, contextTokens: cut.contextTokens, contextWindow: cut.contextWindow }`. With no cut, it takes the existing "nothing to fork from yet" path.
- Test: `apps/server/src/agents/event-store.test.ts`, `apps/server/src/sessions/session-service.test.ts` (an antigravity case), and `apps/server/src/harnesses/antigravity/agy.assembled.test.ts`, modelled on `codex/codex.assembled.test.ts`.

- [ ] **Step 1: Write the failing tests**:
  - `"lastForkCut returns the newest turn_end cut and context"`;
  - `"lastForkCut ignores turn_ends without cutId"`;
  - `"From main on an antigravity agent forks at the last cut"` (the fake's log shows `session/fork` with that `messageId`);
  - `"From main with no completed turn is refused"` (Review Focus 5);
  - assembled: `"an antigravity agent on an api key starts, replies, and its hook closes a self-started turn"` (fake agy `schedule-wake`, hooks through the real listener route);
  - assembled: `"a planted .agents/hooks.json errors the start with the §3.1 copy"`.
- [ ] **Step 2: Run** these three test files with your `DATABASE_URL`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them. Then `pnpm --filter @brownie/server exec tsc --noEmit`, `pnpm --filter @brownie/cli exec tsc --noEmit`, and `pnpm biome check apps/server/src/harnesses/antigravity apps/cli/src apps/server/src/mcp`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): Antigravity From main and an end-to-end start`. Open the PR against `feat/agy-3-agy-profile`.
