# Antigravity PR 1: shared plumbing — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Open every closed harness union to a third id, `antigravity`, so the later PRs plug in without touching the shared shapes again. Until PR 4, an Antigravity start is refused with "Antigravity isn't installed on this server."

**Architecture:** Shared metadata and the deny-rule policy live in `packages/shared/src/harnesses/antigravity.ts`. Three things are added in a harness-neutral way:
- the hook payload schema (`packages/shared/src/harness-hooks.ts`);
- `turn_end.cutId` / `turn_end.context`;
- the `ForkPoint` ACP arm.

Every `Record<HarnessId, …>` gains an entry, and every `=== "codex"` / `!== "claude"` branch listed below gets an explicit decision.

**Tech Stack:** TypeScript, zod 4, drizzle, vitest, React (map entries only).

**Spec:** `docs/superpowers/specs/2026-12-24-antigravity.md` (§7, §8, §10, §11, §14.1). Index and contracts: `docs/superpowers/plans/2026-12-24-antigravity.md`.

## Global Constraints

The index's Global Constraints apply in full (commits by Or Levi with no trailer, no merge/force-push/stash, scoped tests only, your own `DATABASE_URL` port, plain names on GitHub, final CPO copy verbatim). Branch `feat/agy-1-plumbing`, based on `spec/antigravity-harness`.

## Review Focus

1. **A config folder holding another harness's file.**
   - An Antigravity profile or agent folder holding `settings.json` or `codex.toml` must get the `foreignConfigFile` refusal.
   - A Claude agent holding `antigravity.json` must be refused too.
   - Test in Task 2.
2. **A hook payload with extra or huge fields** (agy adds `lastUserInput`, `transcriptPath`, `result`) must be stripped or refused, never passed on. Test in Task 3.
3. **A Google credential row without an account key, or with a stored value,** must be refused by the database, not only by the service. Test in Task 4.
4. **An agy deny rule like `command(regex:[`** (a regex that doesn't compile) must be a profile issue, not a crash at start. Test in Task 1.
5. **An Antigravity agent started before PR 4** must get a plain "isn't installed" error, not a crash in a missing driver. Test in Task 5.

---

### Task 1: The harness id, the credential kind, and the `ANTIGRAVITY` meta and policy

**Files:**
- Modify: `packages/shared/src/harnesses/id.ts:4` (enum gains `"antigravity"`)
- Modify: `packages/shared/src/harnesses/credential-kind.ts:4` (enum gains `"google"`)
- Create: `packages/shared/src/harnesses/antigravity.ts`
- Modify: `packages/shared/src/harnesses/index.ts`:
  - `HARNESSES`, `HARNESS_POLICIES` and re-exports;
  - `HarnessMeta.permissionsFile` type → `"settings.json" | "codex.toml" | "antigravity.json"`.
- Test: `packages/shared/src/harnesses/antigravity.test.ts`

**Interfaces:**
- Produces:
  - `ANTIGRAVITY: HarnessMeta`, `antigravityPermissions: PermissionPolicy<AgyPerms>`, `AgyPerms`, `AGY_ACTIONS`, `parseAgyRule`, `antigravityJsonSchema`, `antigravityEfforts` (signatures in the index).
  - `ANTIGRAVITY` values:
    - `label: "Antigravity"`;
    - `capabilities` exactly as in spec §10;
    - `localRisk: "antigravity-local"` (spec §7, §16 S6);
    - `credentialKinds: ["google", "api_key"]`;
    - `credentialHints: { google: "Free plan works", api_key: "Recommended for large fleets" }`;
    - `efforts: []`;
    - `configFiles: ["antigravity.json"]`;
    - `permissionsFile: "antigravity.json"`;
    - `yamlKeys: []`;
    - `agentEditable: ["deny"]`.
  - `antigravityJsonSchema = strict({ deny: z.array(z.string().min(1).max(500)).max(200).optional() })`.

- [ ] **Step 1: Write the failing tests**

```ts
test.each([
  ["command(rm -rf)", { action: "command", target: "rm -rf" }],
  ["mcp(github/*)", { action: "mcp", target: "github/*" }],
  ["read_file(/home/agent/.ssh)", { action: "read_file", target: "/home/agent/.ssh" }],
])("parseAgyRule reads %s", (rule, want) => expect(parseAgyRule(rule)).toEqual(want));
test.each(["shell(ls)", "command()", "command(rm", "rm -rf", "command(regex:[)",
  "read_file(src/*.ts)", "write_file(~bob/x)", "read_file(/etc/**)"])(
  "parseAgyRule refuses %s", (rule) => expect(parseAgyRule(rule)).toBeUndefined());
test("removing a deny rule loosens; adding one doesn't", () => {
  const before = { deny: ["command(rm)", "mcp(x/*)"] };
  expect(antigravityPermissions.loosens(before, { deny: ["mcp(x/*)"] })).toEqual([
    { severity: "error", file: "antigravity.json", path: "deny.0", message: "Deny rules can only be removed by a human." },
  ]);
  expect(antigravityPermissions.loosens(before, { deny: [...before.deny, "command(curl)"] })).toEqual([]);
});
test("read keeps only well-formed rules", () =>
  expect(antigravityPermissions.read({ settings: { deny: ["command(rm)", 3, "bogus"] } } as never))
    .toEqual({ deny: ["command(rm)"] }));
```

- [ ] **Step 2: Run** `pnpm vitest run packages/shared/src/harnesses/antigravity.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** `antigravity.ts`. `parseAgyRule`:
  - match `^(command|read_file|write_file|read_url|execute_url|download_url|mcp)\((.+)\)$`;
  - for a `command(regex:…)` target, `new RegExp(pattern)` inside try/catch (a throw → undefined);
  - for `read_file` / `write_file`: a `*` anywhere but as the whole target → undefined; a `~` other than a leading `~/` → undefined (spec §16 S5; `~/` is expanded at start in PR 6);
  - export `agyRuleProblem(rule): string | undefined` beside it, giving the issue text: "Use a folder path, not a glob." for a glob, "Use an absolute path; ~ isn't expanded." for `~user` (copy pending the CPO, spec §16), else `Not an Antigravity rule: use action(target), like command(rm -rf).`;
  - `read` filters with `parseAgyRule`;
  - `loosens` mirrors `codexPermissions.loosens` (by string, `path: deny.<n>`).
- [ ] **Step 4: Run** the test. Expected: PASS. Then `pnpm --filter @brownie/shared exec tsc --noEmit`: it lists every `Record<HarnessId, …>` site. Tasks 5-6 fix them, so this PR's typecheck is green only at the end.
- [ ] **Step 5: Commit** `feat(shared): the antigravity harness id, google credential kind and agy deny-rule policy`.

### Task 2: `antigravity.json` as a profile and agent file

**Files:**
- Modify: `packages/shared/src/profiles.ts:23` (`PROFILE_FILES` gains `"antigravity.json"`)
- Modify: `apps/server/src/profiles/validate.ts:312-321`: the own file parsed per harness (`codex.toml` → `parseCodexToml`, `antigravity.json` → new `parseAntigravityJson`, else `parseSettingsJson`)
- Modify: `apps/server/src/agents/config-store.ts:285-300`, the same branch
- Create: `apps/server/src/profiles/antigravity-json.ts`, which exports `parseAntigravityJson(text: string, err: (file: ProfileFile, message: string, path?: string) => void): Record<string, unknown> | undefined`
- Test: `apps/server/src/profiles/antigravity-json.test.ts`; extend `apps/server/src/profiles/validate.test.ts`

- [ ] **Step 1: Write the failing tests**:
  - `"an antigravity profile with settings.json gets the foreign-file refusal"`: issue `{file: "settings.json", message: "Antigravity agents don't use settings.json. Their permissions are in antigravity.json."}`;
  - `"a claude profile with antigravity.json is refused"`;
  - `"antigravity.json with an unknown key is an issue"`;
  - `"a deny rule that isn't action(target) is an issue at deny.<n>"` (message `Not an Antigravity rule: use action(target), like command(rm -rf).`);
  - `"read_file(src/*.ts) is an issue: Use a folder path, not a glob."`;
  - `"a valid antigravity.json becomes the doc's settings"`.
- [ ] **Step 2: Run** `DATABASE_URL=postgres://…:<your port>/… pnpm vitest run apps/server/src/profiles/antigravity-json.test.ts apps/server/src/profiles/validate.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** `parseAntigravityJson` uses `JSON.parse`, then `antigravityJsonSchema`, then `agyRuleProblem` per entry.
- [ ] **Step 4: Run** the tests again. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): antigravity.json is an Antigravity agent's harness-owned file`.

### Task 3: Hook payload schema, `turn_end` fork fields, `ForkPoint` and `HarnessProcess.hook`

**Files:**
- Create: `packages/shared/src/harness-hooks.ts`, exported from `packages/shared/src/index.ts`
- Modify: `packages/shared/src/events.ts` (the `turn_end` object gains `cutId: z.string().max(200).optional()` and `context: z.object({ tokens: z.number().int().nonnegative(), window: z.number().int().positive().optional() }).optional()`)
- Modify: `packages/harness/src/types.ts:107` (the `ForkPoint` union gains `{ sessionId: string; messageId: string }`; `HarnessProcess` gains `hook?(payload: HarnessHookPayload): void`)
- Modify: `packages/harness/src/codex/driver.ts:37` (the refusal also covers the ACP arm: `if (opts.fork && !("threadId" in opts.fork))`, unchanged text) and the Claude driver's fork guard (refuses any fork that has no `snapshotId`)
- Test: `packages/shared/src/harness-hooks.test.ts`

**Interfaces:**
- Produces: `harnessHookPayloadSchema`, `HarnessHookPayload`, `AgyHookArgs`, `AGY_HOOK_EVENTS`. Limits:
  - ids ≤ 200 chars;
  - names ≤ 100;
  - `CommandLine` ≤ 500;
  - `Role` ≤ 200;
  - `CronExpression` ≤ 100;
  - `terminationReason` ≤ 100;
  - `ConversationIds` ≤ 50 items;
  - `Subagents` ≤ 20 items, each `{Role?, TypeName?}`;
  - `promptHash`: exactly 16 lowercase hex chars, accepted only on `SessionStart` with `conversationId ≠ rootConversationId` (a `superRefine`; spec §5.1).
  - Every object is `.strip()`: unknown keys are dropped, not refused.

- [ ] **Step 1: Write the failing tests**:
  - `"a live PreToolUse payload keeps only allowlisted fields"`: input from F§4 plus `lastUserInput`, `transcriptPath`, `result` and `toolCall.args.Prompt`; output without them;
  - `"a CommandLine over 500 chars is refused"`;
  - `"an unknown hookEventName is refused"`;
  - `"Stop keeps fullyIdle and terminationReason"`;
  - `"a child's SessionStart keeps promptHash"`;
  - `"promptHash on the root's SessionStart or on PreToolUse is refused"`;
  - `"a promptHash that isn't 16 hex chars is refused"`.
- [ ] **Step 2: Run** `pnpm vitest run packages/shared/src/harness-hooks.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the schema and the type edits.
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(shared): the hook payload schema, turn_end fork fields and the ACP fork point`.

### Task 4: Credentials in the database

**Files:**
- Modify: `packages/db/src/schema/team.ts:57-105`:
  - `kind` type adds `"google"`;
  - `credentials_harness_kind` adds `OR (${t.harness} = 'antigravity' AND ${t.kind} IN ('api_key','google'))`;
  - `credentials_value_enc` becomes `valueEnc IS NOT NULL OR kind IN ('chatgpt','google')`;
  - new check `credentials_google_shape`: `kind <> 'google' OR (account_key IS NOT NULL AND value_enc IS NULL)`.
- Create: the generated migration `packages/db/migrations/0014_*.sql` (`pnpm --filter @brownie/db generate`). Commit it as generated.
- Test: extend `packages/db/src/schema.constraints.test.ts`

- [ ] **Step 1: Write the failing tests** (`test.each`):
  - antigravity + `chatgpt` refused;
  - antigravity + `oauth_token` refused;
  - `google` without `account_key` refused;
  - `google` with `value_enc` refused;
  - antigravity + `google` with key and no value accepted;
  - antigravity + `api_key` with a value accepted.
- [ ] **Step 2: Run** `DATABASE_URL=… pnpm vitest run packages/db/src/schema.constraints.test.ts`. Expected: FAIL.
- [ ] **Step 3: Edit the schema** and generate the migration.
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(db): antigravity credentials (google sign-in, Gemini API key)`.

### Task 5: Server unions and branches

**Files and decisions:**
- `apps/server/src/config.ts:42`: `harnessBins.antigravity` from `BROWNIE_AGY_BIN` (default `agy` found on PATH as for Codex) and `BROWNIE_DOCKER_AGY_BIN` (default `/usr/local/bin/agy`).
- `apps/server/src/harnesses/types.ts:109-117`: `binary.name` gains `"agy"`, and `imageLabel` gains `"io.brownie.agy.version"`.
- `apps/server/src/harnesses/index.ts`: register `createAntigravityStubAdapter(o.bins.antigravity)` from new `apps/server/src/harnesses/antigravity/stub.ts`, with `ANTIGRAVITY` fields and a driver whose `start` throws `Error(HARNESS_NOT_INSTALLED("Antigravity"))`. PR 4 deletes it.
- `apps/server/src/mcp/server.ts:30`: `antigravity: { key: "callId", valid: /^[A-Za-z0-9_:-]{1,200}$/ }`. The plan assumes agy sends no per-call `_meta` id; PR 3's live smoke checks this, and if it sends none, `callIdOf` returns null as for an unknown id.
- `apps/server/src/runners/runners-service.ts:280`: `"harness_antigravity"` after `"harness_codex"`.
- `apps/server/src/drive/layout.ts`:
  - `agyHomeFolder(ref, sessionRef?)` and `agyHomeOf(folder, ref, owner)` (`.agy-home` / `.agy-home-<ref>`);
  - `agyAccountFolder(key)` = `/accounts/antigravity/<key>`;
  - `AGY_TOKEN_FILE`;
  - `agyAccountTokenFile(key)` = `${agyAccountFolder(key)}/.gemini/${AGY_TOKEN_FILE}`;
  - `GENERATED` gains `|\.agy-home(-[^/]+)?\/(AGENTS\.md|antigravity-cli\/settings\.json|config\/hooks\.json)`.
- `apps/server/src/sessions/start-over.ts:159`: `if (harness === "antigravity") return false;`, with the comment "agy's conversation store is its own undocumented files: Start over moves nothing; an ex-main restore starts a new agy session".
- `apps/server/src/sessions/session-service.ts`: `keptSnapshot` and `checkFork` already skip non-Claude harnesses. `snapshot` gains an antigravity arm that returns `missing` until PR 4.
- `apps/server/src/credentials/credential-service.ts:123,400,415`: these are ChatGPT account queries. Leave them Codex-only; PR 5 adds the google arm.
- `apps/server/src/runners/isolation/docker/agent-container.ts`: no change (its maps are built from the registry).
- `apps/server/src/chief-of-staff/config-actions.ts:67`: leave it (PR 7 replaces the `"claude"` fallback).
- **Test:**
  - extend `apps/server/src/drive/layout.test.ts` (`isGeneratedFile(".agy-home/config/hooks.json")` true, `".agy-home/config/agents/x.md"` false);
  - extend `apps/server/src/mcp/server.test.ts` (an antigravity call id with a colon is read);
  - add `apps/server/src/harnesses/antigravity/stub.test.ts` (`start` throws the not-installed text).

- [ ] **Step 1: Write the failing tests** above.
- [ ] **Step 2: Run** them with `DATABASE_URL=…`. Expected: FAIL.
- [ ] **Step 3: Implement** the edits listed.
- [ ] **Step 4: Run** the tests, plus `pnpm --filter @brownie/server exec tsc --noEmit`. Expected: PASS, with no server errors left.
- [ ] **Step 5: Commit** `feat(server): antigravity in every harness union, refused until its adapter lands`.

### Task 6: Web unions (map entries only)

**Files:**
- `apps/web/src/components/harness-logo.tsx:10`: add `antigravity: antigravityMark` from new `apps/web/src/components/harness-logos/antigravity.svg`. Take it from Lobe Icons at the commit `harness-logos/README.md` pins (`antigravity.svg`, monochrome), and add its line to that README.
- `apps/web/src/features/config/permissions-section.tsx:43`: `antigravity: AntigravityRawPermissions`, a two-line component in the same file that shows `CONFIG_COPY.settingsFileNote` and the raw button for `antigravity.json`. PR 6 replaces it with the form.
- `apps/web/src/features/config/run-settings-section.tsx:73`: `antigravity: { unset: RUN_SETTINGS_COPY.agyDefault, unsetEffort: RUN_SETTINGS_COPY.modelDefault }`, with `agyDefault: "Antigravity's default"` in the copy file.
- `apps/web/src/features/onboarding/step-connect.tsx:30`: `antigravity: "Google"`.
- `apps/web/src/features/agents/agent-form-state.ts`: none (`Partial`).
- **Test:** `pnpm --filter @brownie/web exec tsc --noEmit` is the gate here. Map entries carry no behaviour of their own, and PR 7 tests the screens.

- [ ] **Step 1: Add the entries.**
- [ ] **Step 2: Run** `pnpm --filter @brownie/web exec tsc --noEmit` and `pnpm biome check apps/web/src/components apps/web/src/features/config apps/web/src/features/onboarding`. Expected: clean.
- [ ] **Step 3: Commit** `feat(web): antigravity entries in the harness maps`.

### Task 7: The whole PR's checks

- [ ] Run `pnpm -r exec tsc --noEmit --checkers 1` once (scoped packages: shared, harness, db, server, web, cli). Then lint the changed paths and run every test file this PR touched, with `DATABASE_URL` pinned.
- [ ] Open the PR (template filled in; links the spec and this plan) against `spec/antigravity-harness`.
