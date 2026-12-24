# Antigravity PR 7: UI — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Antigravity shows everywhere a harness shows, with the CPO's final copy and the designer's amendments:
- the picker, onboarding, credentials with Google sign-in and a Gemini key, and run settings;
- subagent cards, the background popover's "Stop all background work", refusals, usage, and runner checks;
- the Chief of Staff's default harness.

**Architecture:**
- **Web:** each surface already keys on `HarnessId` through maps (PR 1 added the entries). This PR fills in behaviour:
  - a Google sign-in feature folder modelled on `codex-sign-in/`, reusing Claude's `SignInPanel`;
  - a "no tokens, no result text" variant of the subagent card body, chosen by data on the card, not a boolean prop;
  - the popover action.
- **Server:** a few small arms (the interrupt route, CoS default, runner checks). `DESIGN.md` gets the M2 and M5 amendments.

**Tech Stack:** React 19, TanStack Query, Testing Library, Fastify; apply `vercel-react-best-practices` and `vercel-composition-patterns` to every component task.

**Spec:** `docs/superpowers/specs/2026-12-24-antigravity.md` §4 (stopping a wait), §5 (cards), §11, §16 (M2, M3, M4, M5, M8, S2, S3, S4, S9, S11, S12, C1-C3, the popover action). Index: `docs/superpowers/plans/2026-12-24-antigravity.md`.


## Carry-overs from PR 1 (CTO, 2026-12-24)

- The SSH Host runner check probes `bin: id` (`app.ts` around line 653), which runs `antigravity --version`. Probe by the adapter's `binary.name` (`agy`) instead. Test: the antigravity row runs `agy --version`.

## Global Constraints

The index's Global Constraints apply in full. Branch `feat/agy-7-ui`, based on `feat/agy-6-permissions`.
- **No "Preview" label and no "Untested · beta" badge anywhere on Antigravity**, including the Google sign-in (Or, 2026-12-24). A test asserts the absence on the picker and the credential form.
- Use the Antigravity mark, never Google's "G".
- M3 parts (picker filter, onboarding team account `ACCOUNT_OF.antigravity`) land only with PR 5's Task 5. Without Or's answer, leave them out and say so.
- Web tests: Testing Library by role and name, no CSS-class assertions. Server tests use your own `DATABASE_URL`.

## Review Focus

1. **"Stop all background work" while no turn is open** must reach `session/cancel`. Today `POST /api/agents/:ref/interrupt` answers 409 `no_open_turn`, so the button would silently fail. Test in Task 1.
2. **A subagent card with no token figure** must drop the unit ("4 tool calls · Running `npm test`"), never show "0 tokens". Test in Task 4.
3. **A saved model the current credential doesn't offer** must show "Not offered by credential {name}." and stay selected, not silently switch. Test in Task 5.
4. **Three harness choice cards in a narrow column** must stack one per row (never 2 + 1). Test in Task 2.
5. **A Google credential's ⋯ menu** must offer Sign in again and no Replace. A lost one reads "Expired · sign in again". Test in Task 3.

---

### Task 1: Server arms: background stop, Chief of Staff default, runner checks

**Files:**
- Modify: `apps/server/src/routes/agents.ts:655`. With no open turn, interrupt answers 202 and calls `control("interrupt")` when the runtime has open background tasks and the harness's `HarnessCapabilities` say no `stop_task`. Otherwise it keeps 409 `no_open_turn`.
- Modify: `apps/server/src/chief-of-staff/chief-of-staff-service.ts:214` and `config-actions.ts:67`. The fallback becomes `defaultHarness()`: the first harness in `["claude", "codex", "antigravity"]` (CPO order) that is installed and has a usable credential, else `"claude"`. Put it in `apps/server/src/harnesses/default-harness.ts`.
- Modify: `apps/server/src/runners/runners-service.ts`: the `harness_antigravity` check (PR 1 added the id).
  - Copy, verbatim: "Antigravity isn't installed for {user}." / "Agents here can't use Antigravity."
  - Generalize the rule for three harnesses: a missing harness is a warning while any other is installed, and failed when none is.
- Test: `apps/server/src/routes/agents.test.ts`, `apps/server/src/harnesses/default-harness.test.ts`, `apps/server/src/runners/runners-service.test.ts`

- [ ] **Step 1: Write the failing tests**:
  - `"interrupt with no turn but open background tasks on antigravity → 202 and control(interrupt)"` (Review Focus 1);
  - `"interrupt with no turn and no tasks → 409 no_open_turn"` (unchanged);
  - `"default harness: claude, then codex, then antigravity, by installed + usable credential"`;
  - `"runner check: agy missing with claude installed → warning with the CPO copy; nothing installed → failed"`.
- [ ] **Step 2: Run** these three test files with your `DATABASE_URL`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): background stop with no turn, the default harness order, the agy runner check`.

### Task 2: Picker, onboarding, profiles, spawn

**Files:**
- Modify: `apps/web/src/features/harnesses/harness-picker.tsx`. With three or more options, the cards stack in one column (full width, same anatomy). They go 3-up only when each card gets at least 11rem, using a container query, never 2 + 1. The Antigravity card's second line comes from `credentialHints`.
- Modify: `DESIGN.md:330` (Choice cards), with the M5 amendment, verbatim: "with three or more options the cards stack in one column (full width, same anatomy), and they go 3-up only when each card gets at least 11rem. Never 2 + 1."
- Modify: `apps/web/src/features/onboarding/onboarding-connect.tsx` and `step-connect.tsx`. Antigravity's connect row offers "Sign in with Google" (Task 3's panel), then the key. The row's second line is the consent note (PR 5 / spec §8 copy per M3's answer).
- Modify: `apps/web/src/features/agents/sidebar-tree.tsx`, the profile list and the spawn form, at the `=== "codex"` sites PR 1 listed: Antigravity follows the map entries, with no new branches. Each remaining `if` becomes a map lookup.
- Test: `harness-picker.test.tsx`, `onboarding-connect.test.tsx`

- [ ] **Step 1: Write the failing tests**:
  - `"three harness cards render as one column of radios"` (assert the `radiogroup`'s layout attribute that the container query sets, e.g. `data-layout="stack"` at a 30rem container; no class assertions);
  - `"Antigravity's card shows its mark, name and hint, and no Preview or beta badge"`;
  - `"onboarding offers Sign in with Google for Antigravity first, then a key"`.
- [ ] **Step 2: Run** `pnpm vitest run apps/web/src/features/harnesses/harness-picker.test.tsx apps/web/src/features/onboarding/onboarding-connect.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): Antigravity in the harness picker and onboarding`.

### Task 3: Credentials: Google sign-in, Gemini key, rows

**Files:**
- Create: `apps/web/src/features/settings/agy-sign-in/api.ts` (PR 5's routes and `agySignInStateSchema`), `use-agy-sign-in.ts` (TanStack Query: start, poll, submit, cancel), and `google-sign-in.tsx`. The last renders `SignInPanel` (`features/settings/sign-in/sign-in-panel.tsx`) with:
  - "Open sign-in page" with Copy link;
  - the field **"Code or address"** with the hint "After you sign in, copy the code, or the whole address if the page doesn't load.";
  - then the primary.
  - Outcomes, verbatim: "The sign-in expired. Start it again.", "Paste the code or the address.", "This Google account is already added as {name}.", "Sign-in didn't complete. Try again."
  - Success shows "Signed in as <email>" once.
- Modify: `apps/web/src/features/settings/forms/add-credential-form.tsx`. For Antigravity, the methods are "Sign in with Google" (preselected), then "Paste an API key" with the hint "From Google AI Studio".
  - The key field is masked, with the reveal eye.
  - A value not starting with `AIza` shows the non-blocking warning "This doesn't look like a Gemini API key."
  - The consent note is the muted hint under the Google method (not repeated in Sign in again).
- Modify: `sheets/sign-in-again-sheet.tsx`, the `google` arm (`replace` = the credential).
- Modify: `credentials-section.tsx`, for `google` rows:
  - the kind label is "Google account";
  - the ⋯ menu has Sign in again and no Replace;
  - the lost state shows "Expired · sign in again".
  - A harness with `rateLimitSignals: false` renders no `RateLimitLine` (M8). The pause badge "Rate-limited until 14:30" / "retrying at …" stays.
- Modify: `apps/web/src/features/usage/usage-tables.tsx`. For such a harness, the Rate limit column shows "—" with the accessible label "Not reported".
- Test: `google-sign-in.test.tsx`, `add-credential-form.test.tsx`, `credentials-section.test.tsx`, `usage-section.test.ts`

- [ ] **Step 1: Write the failing tests** (a mocked `fetch` at the API boundary):
  - `"Google sign-in: open page, paste code, success shows Signed in as"`;
  - `"each failure shows its CPO sentence"` (`test.each`);
  - `"Antigravity's add form preselects Sign in with Google; API key is second with its hint"`;
  - `"a key not starting with AIza warns but saves"`;
  - `"a google row: Google account, menu has Sign in again and no Replace"` (Review Focus 5);
  - `"a lost google row reads Expired · sign in again"`;
  - `"no rate-limit line for Antigravity rows"`;
  - `"usage shows — Not reported for Antigravity"`;
  - `"no Preview or beta badge on the Google method"`.
- [ ] **Step 2: Run** these four test files. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): Antigravity credentials: Google sign-in and Gemini keys`.

### Task 4: The session: subagent cards, the background popover, Stop, refusals

**Files:**
- Modify: `apps/web/src/features/session/subagent-card.tsx`:
  - The header "Subagent · <Role>" leaves out a `subagentType` of `self` (the harness sends none; nothing to branch on).
  - **One card per `invoke_subagent` call** (D37; agy takes one flat `{Prompt, Role, TypeName}` per call), keyed `<callId>/<childConversationId>`.
  - **Uncertain join** (D27, revised after the PR 3 smoke): a card PR 3 marks `roleUncertain` (parallel calls whose children started while several calls were waiting) shows the header "Subagent" with no Role, and no prompt in the expanded body. PR 3 emits such cards without `description`, `prompt` and `subagentType`, so PR 7 hides the prompt and description for them rather than rendering empty fields. Test: an uncertain card renders "Subagent" only; a certain one renders "Subagent · echoer".
  - (Designer) The uncertain header has no trailing " · ", and its accessible name is "Subagent in this session · Running", with no empty segment. Cards are never numbered (that would imply a pairing we don't know); each card's live line is what tells them apart.
  - The live line drops the tokens unit when `tokens` is absent (PR 3 made it optional).
  - The Done body, when the card has no result text and the harness reports none (`HARNESSES[h].capabilities` plus a card `resultText === undefined`): collapsed shows the figures ("6 tool calls · 1m 12s"). Expanded shows the prompt, the child's tool rows and the muted line "Antigravity doesn't report what subagents write."
  - Write it as a `SubagentBody` slot with two small bodies (`ResultBody`, `FiguresBody`) picked from data, not a boolean prop.
- Modify: `apps/web/src/features/session/compaction-marker.tsx` (D36): when the `compacted` event has no `preTokens`/`postTokens` (PR 3 made them optional; agy reports them only when the size actually fell), the label is "Compacted (manual)" with no figures. Test both cases. (Designer) Never "· 0 → 0 tokens", and never a size that went up.
- Modify: `DESIGN.md:344` (Subagent cards), with the M2 amendment: "a harness that reports no subagent text or tokens shows figures and tool rows, plus the one-line note."
- Modify: `apps/web/src/features/session/background-tasks.tsx`. For a harness without `stop_task`, the popover gets one **"Stop all background work"** action with the muted line "Stops its subagents, commands and timers, including servers it started."
  - It is one click, with no confirm.
  - While stopping it shows "Stopping…" with a spinner.
  - A failure is a crimson line in the popover: "Couldn't stop background work. Try again." (CPO, final).
  - It calls the interrupt route (Task 1).
- Modify: `apps/web/src/components/composer/stop-button.tsx` and the composer hint. For Antigravity, the tooltip is "Stops the turn, its subagents and all background work, including servers it started."
- Modify: the error row (find it from `turn_end` / `error` rendering in `features/session`):
  - The header shows Brownie's sentence (no "⚠"), and agy's text goes in Show details as untrusted text.
  - "out of quota" links to `Settings › Credentials?credential=<id>`.
- Test: `subagent-card.test.tsx`, `background-tasks.test.tsx`, `stop-button.test.tsx`, and the error row's test

- [ ] **Step 1: Write the failing tests**:
  - `"an antigravity card: Subagent · echoer, no 'self'"`;
  - `"running line without tokens: '4 tool calls · Running npm test'"` (Review Focus 2);
  - `"done, collapsed: figures; expanded: prompt, tool rows, the no-text line"`;
  - `"two cards from one call stay separate by key"`;
  - `"the popover's Stop all background work calls interrupt once and shows Stopping…"`;
  - `"a failed stop shows the line in the popover"`;
  - `"Antigravity's Stop tooltip is the CPO copy"`;
  - `"a refusal shows the sentence without ⚠, agy's text under Show details"`;
  - `"out of quota links to the credential"`.
- [ ] **Step 2: Run** these test files. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): Antigravity subagent cards, background stop and refusals`.

### Task 5: Run settings: models per credential

**Files:**
- Modify: `apps/web/src/features/config/run-settings-section.tsx`:
  - Until the credential's list arrives, the picker shows the unset "Antigravity default" item (`RUN_SETTINGS_COPY.agyDefault`, PR 1). There is no static family.
  - Options are labelled with the model's `label` (ACP `name`).
  - Efforts come from the model's `efforts` (thought levels).
  - A saved model not in the list gets the warning "Not offered by credential {name}." and stays selected.
- Test: `run-settings-section.test.tsx`

- [ ] **Step 1: Write the failing tests**:
  - `"before the list: Antigravity default only"`;
  - `"the list shows ACP names, efforts are thought levels"`;
  - `"a saved model not offered warns with the credential's name and stays selected"` (Review Focus 3).
- [ ] **Step 2: Run** `pnpm vitest run apps/web/src/features/config/run-settings-section.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it. Then `pnpm --filter @brownie/web exec tsc --noEmit`, `pnpm --filter @brownie/server exec tsc --noEmit` and `pnpm biome check apps/web/src apps/server/src/routes apps/server/src/chief-of-staff apps/server/src/runners DESIGN.md`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): Antigravity models and thought levels in run settings`. Open the PR against `feat/agy-6-permissions`.
