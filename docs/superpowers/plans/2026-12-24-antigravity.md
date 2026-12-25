# Antigravity harness (T-23): plan index and stack

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement each PR plan task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Google's Antigravity CLI (`agy` 1.6.4) runs as a third Brownie harness, through a new harness-neutral ACP driver with Antigravity as its first profile.

**Architecture:** `packages/harness/src/acp/` is a JSON-RPC 2.0 ACP client and driver. It knows nothing about agy; everything agy-specific plugs in through `AcpProfile` (`packages/harness/src/antigravity/`). The server adapter (`apps/server/src/harnesses/antigravity/`):
- writes a per-process gemini dir on the drive;
- links an account's token file for a Google sign-in;
- turns agy's hooks (`bwn hook antigravity` → `POST /api/harness-hooks` on the agent listener) into Waiting and subagent rows.

**Tech Stack:** TypeScript (Node 24), zod 4, vitest 5, Fastify, drizzle (Postgres), React 19 and Tailwind in `apps/web`, Docker (`images/base`).

**Spec:** `docs/superpowers/specs/2026-12-24-antigravity.md`. **Findings:** `docs/superpowers/specs/2026-12-24-antigravity-findings.md` (cited as F§n). Read both before any PR.

## Global Constraints (every PR)

- Commits are authored and committed by Or Levi, with **no** `Co-Authored-By` trailer: `env -u GIT_AUTHOR_NAME -u GIT_AUTHOR_EMAIL -u GIT_COMMITTER_NAME -u GIT_COMMITTER_EMAIL git commit …`. After any rebase, re-check the author and committer of every commit.
- Never merge, never force-push, never use `git stash`.
- Never run the full suite. Run the changed files' tests (`pnpm vitest run <files>`), a scoped typecheck (`pnpm --filter <pkg> exec tsc --noEmit`) and lint (`pnpm biome check <paths>`). No `vitest related` or `--changed` on shared modules.
- Every server test command pins `DATABASE_URL` to **your own** Postgres port (assigned by the CTO, 5538+). Never use :5432, :3000 or :3001, which are live. The main checkout's `.env` points at the live database.
- No live agy in CI: tests run against `fake-agy.mjs`.
- On GitHub use plain names only, with any `@handle` in backticks.
- Keep the repo binary-clean. Screenshots go to /tmp and onto the PR with `gh pr comment <n> --attach`. The Antigravity logo is an SVG text file, which is fine.
- Copy is the CPO's final copy, verbatim from the spec (§3.1, §6, §8, §16). The ones several PRs share:
  - Refusal (§3.1): "Antigravity won't start: the workspace has {path}, which would add {hooks | MCP servers | agents | plugins} Brownie doesn't control. Remove it, then Restart."
  - "Antigravity credential {name} needs you to sign in again."
  - "Antigravity credential {name} is out of quota."
  - "Google rejected this key."
  - "Sign-in didn't complete. Try again."
  - "Antigravity can't use SSE MCP servers. Use a command (stdio) or a Streamable HTTP URL."
  - "Antigravity needs a command (stdio) or a Streamable HTTP URL."
  - "It uses ${NAME}, which isn't one of this agent's env variables or secrets."
  - "Removed {path} from this agent's home: it would add {hooks | MCP servers | agents | plugins | environment variables} Brownie doesn't control. Antigravity settings come from Configure." (D38, one line per removed file)
  - PR 7 design review (CPO):
    - SSH consent: "They run on Antigravity on {runner} as {user}, with no approval prompts. Their only limits are the profile's deny rules."
    - Onboarding help while a Google row shows: "Everyone on this team can use it, except a Google account, which is only for your agents." (otherwise "Everyone on this team can use it."). The Google row's second line in onboarding: "Use your Google account (runs Antigravity). Only your agents can use it. The free plan works." (the full terms reason stays in the Settings method hint).
    - Google Method hint (Settings and onboarding), next to the consent note: "The free plan works." Every signed-out card's status reads "Not signed in".
    - Usage at 375px: "Rate limit not reported" (desktop keeps "—").
    - Code rejected: "Google didn't accept that code. Start sign-in again."
    - Background popover, every harness: "Each one wakes @{handle} when it finishes. Servers keep running until stopped."
    - Unset model/effort everywhere: "Antigravity default".
    - Team radio: labelled by kind ("Google account" / "Gemini API key"). Until M3 is answered, only team API keys are offered, never another person's Google sign-in.
  - Consent (§8, depends on M3, pending with Or): own-only "Only your agents can use this account. Google's terms don't allow sharing one person's plan."; shared "Sign in with your own Google account. Google's terms don't allow sharing one person's plan with other people's agents."
  - The rest (S2-S6, S9, S12, M6, the popover action) is quoted in the PR that uses it.
- No "Preview" label, no backward compatibility, no data migrations (a generated drizzle schema migration is fine).
- **#362 rule** (anything touching `images/`, a Dockerfile or an entrypoint): root commands use absolute paths and the fixed system PATH, never the agent's PATH. agy is pinned by hash with auto-update off, following the `codex-version` pattern.
- **agy's files:** never read, copy or print agy's credential files, and never read its undocumented files (transcripts, SQLite, logs, swarm boards). Scrub fixtures of emails, `user_ids=`, tokens and codes.

## Stack

Each PR's base branch is the previous PR's branch, and each is green on its own.

| # | Branch | Scope | Plan | ≈ files |
|---|---|---|---|---|
| 1 | `spec/antigravity-harness` (PR #476: the spec PR is PR 1) | Shared unions opened, `ANTIGRAVITY` meta and policy, DB check and migration, `ForkPoint` ACP arm, `turn_end.cutId/context`, hook payload schema, exhaustive switch arms (start refuses "Antigravity isn't installed on this server."), drive regex, `CHECK_ORDER`, MCP call-id key | `…-pr1-plumbing.md` | 40 |
| 2 | `feat/agy-2-acp-driver` | `packages/harness/src/acp/` (shared JSON-RPC client moved out of `codex/`, `AcpProfile`, turns, mapper, process, driver) plus a generic `fake-acp.mjs` | `…-pr2-acp-driver.md` | 22 |
| 3 | `feat/agy-3-agy-profile` | `packages/harness/src/antigravity/` (profile, refusals, tools, waiting, hooks), `fake-agy.mjs` with 18 scenarios, the live smoke | `…-pr3-agy-profile.md` | 40 |
| 4 | `feat/agy-4-server-adapter` | Server adapter: workspace (gemini dir, generated files, §3.1 refusal), API key and verify, models, `bwn hook`, the listener route, `AgentRuntime.hook`, fork cut, registry and bins | `…-pr4-server-adapter.md` | 35 |
| 5 | `feat/agy-5-google-sign-in` | PTY `agy login --no-browser` (host or throwaway), account folder and key, token copy and link, verify via `--status`, per-kind lost sign-in (M6), the token link as a credential file (M7), routes and shared schemas, M3 owner filter (separable) | `…-pr5-google-sign-in.md` | 26 |
| 6 | `feat/agy-6-permissions` | `antigravity.json` deny rules → generated `settings.json` (`~/` expanded per runner), `mirrorAgyRules`, always-denied `agy login/logout`, Host acknowledgement and consent copy, the Antigravity permissions form, the secret-blast-radius spec §5.5a note | `…-pr6-permissions.md` | 18 |
| 7 | `feat/agy-7-ui` | Picker (M5 stacking), onboarding, add-credential (Google sign-in + Gemini key), credential rows, usage "Not reported", sign-in-again sheet, subagent cards without text or tokens, "Stop all background work" (and the interrupt route with no turn), refusal rows, run-settings models, Chief of Staff default harness, the agy runner check, DESIGN.md amendments | `…-pr7-ui.md` | 32 |
| 8 | `feat/agy-8-image-docs` | `images/base` agy pin (version, build, hashes), label, checks, workflows; `apps/docs` page | `…-pr8-image-docs.md` | 14 |

Total ≈ 220 hand-written files (Codex #242 was about 100, plus #244's 60). This runs larger because of the generic driver and the hook channel.

**Dependencies:**
- PR 2 needs PR 1's `ForkPoint` and `turn_end` fields.
- PR 3 needs PR 2's `AcpProfile`.
- PR 4 needs PR 3's `createAgyDriver` and `fake-agy`.
- PR 5 needs PR 4's workspace (`syncAgyTokenLink` slot).
- PR 6 needs PR 4's `settings.json` writer.
- PR 7 needs PR 5's routes and PR 6's form slot.
- PR 8 is independent of 2-7 (needs PR 1's label union), but stays last to keep one stack.

## Cross-PR contracts (exact names; defined in the PR shown)

```ts
// PR 1: packages/shared/src/harnesses/id.ts
export const harnessIdSchema = z.enum(["claude", "codex", "antigravity"], {…});
// PR 1: packages/shared/src/harnesses/credential-kind.ts
export const credentialKindSchema = z.enum(["oauth_token", "api_key", "chatgpt", "google"]);
// PR 1: packages/shared/src/harnesses/antigravity.ts
export const ANTIGRAVITY: HarnessMeta;            // id "antigravity", label "Antigravity"
export type AgyPerms = { deny: string[] };
export const antigravityPermissions: PermissionPolicy<AgyPerms>;
export const AGY_ACTIONS = ["command", "read_file", "write_file", "read_url", "execute_url", "download_url", "mcp"] as const;
export function parseAgyRule(rule: string): { action: (typeof AGY_ACTIONS)[number]; target: string } | undefined;
export function agyRuleProblem(rule: string): string | undefined;  // the issue text, or undefined when valid
export const antigravityEfforts: (model: { efforts?: readonly string[] } | undefined) => readonly string[];
// PR 1: packages/shared/src/harness-hooks.ts  (cli, server and harness all import it)
export const AGY_HOOK_EVENTS = ["SessionStart", "PreToolUse", "PostToolUse", "PreInvocation", "PostInvocation", "Stop"] as const;
export const harnessHookPayloadSchema: z.ZodType<HarnessHookPayload>; // strips unknown keys; limits in PR 1 Task 4
export type HarnessHookPayload = {
  hookEventName: (typeof AGY_HOOK_EVENTS)[number];
  conversationId: string; rootConversationId: string;
  toolCall?: { id: string; name: string; args?: AgyHookArgs };
  error?: boolean; fullyIdle?: boolean; terminationReason?: string;
};
export type AgyHookArgs = Partial<{ CommandLine: string; Role: string; TypeName: string; Action: string;
  ConversationIds: string[]; DurationSeconds: number; CronExpression: string; IsDaemon: boolean;
  WaitMsBeforeAsync: number; Subagents: { Role?: string; TypeName?: string }[] }>;
// PR 1: packages/shared/src/events.ts — turn_end gains (harness-neutral, optional):
//   cutId?: string                          // what a later fork cuts after (ACP: the turn's last messageId)
//   context?: { tokens: number; window?: number }
// PR 1: packages/harness/src/types.ts
export type ForkPoint = { snapshotId: string } | { threadId: string; lastTurnId: string } | { sessionId: string; messageId: string };
interface HarnessProcess { /* … */ hook?(payload: HarnessHookPayload): void }
interface AgentRuntimeSpec { /* … */ sessionMcpServers?: AcpMcpServer[] }  // PR 2; header values may hold ${VAR}, expanded from spec.env at send time
// PR 4: apps/server/src/harnesses/types.ts PreparedWorkspace and apps/server/src/drive/prepare.ts Prepared
//   gain sessionMcpServers?: AcpMcpServer[]; apps/server/src/agents/start.ts passes it into the spec beside harnessEnv.
//   Antigravity's Brownie MCP entry: { type: "http", name: "brownie", url, headers: [{ name: "Authorization", value: "Bearer ${BROWNIE_AGENT_TOKEN}" }] }
// PR 2: packages/harness/src/acp/profile.ts
export interface AcpProfile { /* see PR 2 Task 2 */ }
export interface AcpTracker { /* see PR 2 Task 2; PR 3's agy tracker implements it */ }
export type AcpMcpServer = { name; command; args; env } | { type: "http"; name; url; headers };
export function createAcpDriver(profile: AcpProfile, d: { log: DriverLog }): HarnessDriver;
// PR 3: packages/harness/src/antigravity/profile.ts
export const AGY_ARGS: readonly string[]; // ["acp", "--disable-telemetry"]; the driver appends "--gemini-dir", spec.env.BROWNIE_AGY_HOME
export function createAgyDriver(d: { log: DriverLog }): HarnessDriver;
export const AGY_COMMANDS: Command[];      // pre-start list as agy 1.6.4 sends it (F§1): browser, compact, goal, grill-me, learn, plan, schedule, swarm, usage
// PR 3: packages/harness/testing/agy.ts
export function createFakeAgy(scenario: FakeAgyScenario): FakeAgy;
// PR 4: apps/server/src/drive/layout.ts
export const agyHomeOf = (folder: string, ref: string, owner: boolean): string;  // .agy-home / .agy-home-<ref>
export function agyAccountFolder(accountKey: string): string;                   // /accounts/antigravity/<key>
export const AGY_TOKEN_FILE = "antigravity-cli/antigravity-oauth-token-unified";
export function agyAccountTokenFile(accountKey: string): string;                // <folder>/.gemini/<AGY_TOKEN_FILE>
// PR 4: hook route on the agent listener
//   POST /api/harness-hooks   auth: agent token   body: harnessHookPayloadSchema   → 204
// PR 4: apps/server/src/agents/event-store.ts
lastForkCut(agentId: string): Promise<{ cutId: string; contextTokens: number; contextWindow?: number } | undefined>;
```

## Spec points this plan settles (for the TL to confirm)

1. **Event names:** the spec says `turn_complete`, but Brownie's events are `turn_end` plus `usage`. The plan uses those.
2. **Brownie's harness-owned file is `antigravity.json`** (deny rules), not `settings.json`. The workspace translates it into agy's `antigravity-cli/settings.json`, as `codex.toml` becomes `config.toml`. Reusing `settings.json` would make `validate.ts` parse agy deny rules with Claude's schema (`parseSettingsJson`) and blur `foreignConfigFile`.
3. **The fork cut comes from Brownie's own event log** (`turn_end.cutId`), not from agy's files, which are off-limits.
4. **Where the token is born:**
   - `agy login` runs where Codex's sign-in runs: a throwaway container, or the host's tmp HOME.
   - The server then copies the token file's bytes, opaque, never parsed or logged, into `/accounts/antigravity/<key>/.gemini/<AGY_TOKEN_FILE>`, the way Codex moves `auth.json`.
   - The spec's "HOME = the account folder on the runner" isn't reachable from a throwaway.
5. **Status check at start:** the spec's `agy login --status` at every start is carried out as:
   - (a) `prepareWorkspace` checks that the account token file exists and the link resolves (a lost sign-in fails the start);
   - (b) the driver maps `session/new`'s `-32000` to the sign-in-again state.
   - Running agy server-side at every start would need agy on the server.
6. **Resume failures:** the spec's "a second `-32603`" is a retry inside the driver: `AcpProfile.retryResume` resumes once more in the same process, and only then is it `resume_unreadable`, which `isResumeUnrecoverable` accepts.
7. **Whose `Stop` ends the turn:** a `Stop` hook whose `conversationId` equals its `rootConversationId` (the session's own agent). This doesn't depend on the ACP `sessionId` equalling agy's conversation id, which isn't confirmed.
8. **Refusal codes:** the driver's `error` events carry `code` values (`agy_sign_in`, `agy_out_of_quota`, `agy_key_rejected`, `resume_missing`, `resume_unreadable`), which the adapter's `classifyCredentialError` and `isResumeUnrecoverable` read.
9. **Stopping a wait:** `POST /api/agents/:ref/interrupt` answers 409 `no_open_turn` today. PR 7 lets it through when background tasks are open on a harness without `stop_task`.
10. **The image pin is two files:** `agy-version` (`1.6.4`, what `agy --version` prints and the label carries) and `agy-build` (Google's build id, which the download URL needs).
11. **Per-session MCP servers** need a new spec field (`AgentRuntimeSpec.sessionMcpServers`): today MCP servers reach a harness only through its config files.

## Spec gaps left open (need a ruling; the plans flag them in their PR bodies)

- §11 says the server branches are "a `switch` … with exhaustiveness". They are `if` chains and `Record` maps; PR 1 lists every site.
- §11 says `permissionsFile` gains `"settings.json"` for agy; the plan uses `antigravity.json` (point 2).
- `CALL_ID_META` for agy: whether `call_mcp_tool` carries a per-call `_meta` id is unknown until PR 3's smoke.
- §5's `promptHash` match: the PR 3 smoke showed it never matches, so it's dropped (D27 revised). A child joins exactly when only one call is waiting; otherwise the card is uncertain.
