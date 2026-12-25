# Antigravity PR 6: permissions — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Configure's deny rules become agy's `permissions.deny`, with:
- the built-in `agy login` / `agy logout` rules;
- the `bwn run` twins;
- `~/` expanded per runner;
- Host acknowledgement as Codex has it;
- an Antigravity permissions form built like Codex's Forbidden commands.

**Architecture:**
- **Server:** one pure function `agyDenyRules(stored, o)` in `apps/server/src/harnesses/antigravity/deny.ts`, called by PR 4's `agySettingsJson`. Plus `mirrorAgyRules` in `workspace/bwn-rules.ts`.
- **Web:** a doc part `antigravity` (parsed `antigravity.json`) and `antigravity-permissions-form.tsx`, composed from small parts. The form uses explicit variants, not boolean props: the action catalogue is data, and the built-in group is its own read-only component.

**Tech Stack:** TypeScript, React 19, vitest + Testing Library; `vercel-react-best-practices` and `vercel-composition-patterns` apply to Task 3.

**Spec:** `docs/superpowers/specs/2026-12-24-antigravity.md` §7, §16 S5 (both parts), S6. Index: `docs/superpowers/plans/2026-12-24-antigravity.md` (PR 1 defines `AGY_ACTIONS`, `parseAgyRule`, `agyRuleProblem`).


## Carry-overs from PR 1 (CTO, 2026-12-24)

- `regex:` flavour: agy is a Go binary, so its `regex:` rules are taken to be Go RE2. `agyRuleProblem` (PR 1, JS `RegExp`) must also refuse lookaround (`(?=`, `(?!`, `(?<=`, `(?<!`) and backreferences (`\1`-`\9`, `\k<`), with the existing "This regex doesn't compile." (no new copy). Test table: lookahead and backref refused, plain alternation and classes accepted. The docs page (PR 8) says "Go RE2 syntax". There's no live probe: it would need Or's global agy settings changed.
- Until this PR, `AntigravityRawPermissions` shows Claude's `settingsFileNote` (a PR 1 interim). Replace it with the Antigravity form and the CPO note ("Antigravity runs without approval prompts…").
- `antigravity.json` is already in the config-file lists (PR 1). The form writes it; don't re-add it.

## Global Constraints

The index's Global Constraints apply in full. Branch `feat/agy-6-permissions`, based on `feat/agy-5-google-sign-in`.
- Use the CPO copy verbatim (S5, S6). The `~user` error is "Use ~/ or an absolute path." (CPO, final).
- Web tests: Testing Library by role and name. No CSS-class assertions.

## Review Focus

1. **A `regex:` command rule** must get its `bwn run` twins with the `bwn run` tokens as literal tokens before the pattern, and the twins must still compile. Test in Task 1.
2. **`read_file(~/.ssh)` on Docker and on Host** must become `/home/agent/.ssh` and `<host home>/.ssh` respectively; the stored rule stays `~/.ssh`. Test in Task 1.
3. **An agent's own edit that removes a deny rule** (agent-editable `deny`) must be refused with "Deny rules can only be removed by a human.", while adding one is allowed. PR 1's policy test covers the policy; here, test the save path. Test in Task 2.
4. **An unreadable `antigravity.json`** (bad JSON) must show the unreadable line with "Show in file", never an empty list a person could save over. Test in Task 3.
5. **Editing a rule into a glob** (`read_file(src/*.ts)`) must show "Use a folder path, not a glob." inline and keep the row in edit mode. Test in Task 3.

---

### Task 1: The rules agy gets

**Files:**
- Create: `apps/server/src/harnesses/antigravity/deny.ts`
- Modify: `apps/server/src/workspace/bwn-rules.ts`: `mirrorAgyRules(rules: string[], bwnPath: string): string[]`
- Modify: `apps/server/src/harnesses/antigravity/workspace.ts`: `settings.json`'s deny comes from `agyDenyRules`
- Modify: `docs/superpowers/specs/2026-12-14-secret-blast-radius-design.md` §5.5a: one note beside Codex's. Antigravity's command rules get `bwn run` twins but no `--env` twins (`--env` is unbounded and agy matches token by token), the same accepted gap as Codex's prefixes (antigravity spec §7).
- Test: `apps/server/src/harnesses/antigravity/deny.test.ts`, extend `apps/server/src/workspace/bwn-rules.test.ts`

**Interfaces:**
- Produces: `agyDenyRules(stored: string[], o: { home: string; agyPaths: string[]; bwnPath: string }): string[]`, which returns, in order:
  1. the stored rules that `parseAgyRule` accepts, with a leading `~/` in a `read_file` / `write_file` target replaced by `o.home + "/"`;
  2. `command(agy logout)`, `command(agy login)`, then the same two with each of `o.agyPaths` (the runner's absolute agy, plus `/usr/local/bin/agy`);
  3. `mirrorAgyRules` of all the `command(...)` rules above;
  4. de-duplicated, keeping the first occurrence.
- `mirrorAgyRules`:
  - For `command(<p>)` it adds `command(bwn run <p>)`, `command(bwn run -- <p>)`, `command(<bwnPath> run <p>)` and `command(<bwnPath> run -- <p>)`.
  - For `command(regex:<r>)` it adds the same four with the prefix tokens before the pattern, as literal tokens. Read agy's per-token regex rule in its permissions docs and match `mirrorCodexPrefixes`'s comment for the accepted `--env` gap. There are no `--env` twins.
- `home`: Docker `/home/agent`, Host the host user's home. Read it from the runner kind the workspace context already knows (`ctx` has the runner; use the same source as `dockerHomeScrub`'s caller).

- [ ] **Step 1: Write the failing tests** (`test.each`, table-driven, as spec §7 asks):
  - `"command(git push) gets four bwn run twins"`;
  - `"command(regex:^curl .*) gets four twins that compile"` (Review Focus 1);
  - `"read_file(~/.ssh) → /home/agent/.ssh on docker, <home>/.ssh on host"` (Review Focus 2);
  - `"the built-ins are always there, with each absolute agy path"`;
  - `"a stored invalid rule is dropped"`;
  - `"duplicates collapse"`;
  - `"mcp(x/*) gets no twins"`.
- [ ] **Step 2: Run** `pnpm vitest run apps/server/src/harnesses/antigravity/deny.test.ts apps/server/src/workspace/bwn-rules.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**, and wire it into `workspace.ts`.
- [ ] **Step 4: Run** them, plus `apps/server/src/harnesses/antigravity/workspace.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): Antigravity deny rules with built-ins, bwn run twins and ~ expansion`.

### Task 2: Host acknowledgement, the consent note, and the agent's own edits

**Files:**
- Modify: `apps/web/src/features/config/consent-note.ts`: an Antigravity arm (`p.harness === "antigravity"`), with the S6 copy verbatim:
  - Docker: "They run on Antigravity, with no approval prompts. Its limits are its container and the profile's deny rules."
  - Host: "They run on Antigravity on the host, with no approval prompts. Their only limits are the profile's deny rules."
- Modify: the server's Host-ack check (where `localRisk` is enforced for `codex-local`). It reads `HARNESSES[h].localRisk`, so `antigravity-local` needs only a test, unless the check names `codex-local`; then generalize it.
- Test: `apps/web/src/features/config/consent-note.test.ts`, and the server Host-ack test file, plus an agent-edit test in `apps/server/src/agents/config-store.test.ts`

- [ ] **Step 1: Write the failing tests**:
  - `"an antigravity spawn's consent note, docker and host, is the CPO copy"`;
  - `"an antigravity agent on Host needs a human acknowledgement"`;
  - `"an agent removing its own deny rule is refused; adding one saves"` (Review Focus 3).
- [ ] **Step 2: Run** these three test files (the server one with your `DATABASE_URL`). Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them. Expected: PASS.
- [ ] **Step 5: Commit** `feat: Antigravity Host acknowledgement and consent copy`.

### Task 3: The Antigravity permissions form

**Files:**
- Modify: `apps/web/src/features/config/scope.tsx`:
  - the doc gains `antigravity` (`useMemo(() => readJson(files["antigravity.json"]), …)`);
  - `PART_OF["antigravity.json"] = "antigravity"`.
- Modify: `config-page.tsx` (`FILE_OF_PART.antigravity`, harness → file `antigravity: "antigravity.json"`, `CHIEF_BUILT_IN_FILES`), `sections.ts` (`"antigravity.json": "permissions"`), `raw-file-tab.tsx` (`"antigravity.json": "json"`), and `fields.ts` (`agyDeny: ["antigravity", "deny"]`).
- Create: `apps/web/src/features/config/antigravity-permissions-form.tsx`
- Create: `apps/web/src/features/config/agy-rule-catalogue.ts`: the action list as data
- Modify: `apps/web/src/features/config/messages.ts`: `ANTIGRAVITY_PERMISSIONS_COPY`
- Modify: `apps/web/src/features/config/permissions-section.tsx`: `PERMISSIONS_FORMS.antigravity = AntigravityPermissionsForm` and `PERMISSIONS_NOTES.antigravity = AntigravityPermissionsNote` (replacing PR 1's stub)
- Test: `apps/web/src/features/config/antigravity-permissions-form.test.tsx`

**Interfaces:**
- `AGY_RULE_CATALOGUE: Record<AgyAction, { label: string; placeholder: string; help: string }>`. Copy, verbatim from S5:

| action | label | placeholder | help |
|---|---|---|---|
| `command` | Run a command | `git push` | Blocks commands that start with this; start with regex: for a pattern. A guard against mistakes, not a security boundary. |
| `read_file` | Read a file | `~/.ssh` | Blocks this file, or everything in this folder. A guard against mistakes, not a security boundary. |
| `write_file` | Write a file | `.github/workflows` | (files help) |
| `read_url` | Read a URL | `example.com` | Blocks this domain and its subdomains. A guard against mistakes, not a security boundary. |
| `execute_url` | Open a page in the browser | `example.com` | (URL help) |
| `download_url` | Download a URL | `example.com` | (URL help) |
| `mcp` | Use an MCP tool | `github/delete_repo` | Blocks this tool; use server/* for all of a server's tools. A guard against mistakes, not a security boundary. |

- `ANTIGRAVITY_PERMISSIONS_COPY`:
  - `note: "Antigravity runs without approval prompts. Its limits are its container and the rules below."`;
  - `localNote: "Antigravity runs without approval prompts. Here its only limit is the deny rules below."`;
  - `deny: "Deny rules"`;
  - `empty: "No deny rules."`;
  - `help: "A command rule blocks commands that start with the target; start with regex: for a pattern. A guard against mistakes, not a security boundary."`;
  - `builtIn: "Built in"`;
  - `unreadable: "Couldn't read antigravity.json. Fix the file to change these."`;
  - `glob: "Use a folder path, not a glob."`;
  - `tilde: "Use ~/ or an absolute path."`.
- Component tree (composition, no boolean-prop modes):
  - `AntigravityPermissionsNote`: Codex's note pattern with `useRunnerNamed` and `unsandboxed`.
  - `AntigravityPermissionsForm`: the unreadable branch (`doc.antigravity === undefined` while the file text is non-empty), else `<DenyRules />` and `<BuiltInRules />`.
  - `DenyRules`: the group label "Deny rules · N", a ghost Add in that row, the list of `<DenyRuleRow />` and `<DenyRuleEditor />`.
  - `DenyRuleRow`: shows `Label · action` in plain words, then the target in mono, then the ⋯ menu (Edit, Remove), reusing Codex's `EntryMenu` (move it to a shared `entry-menu.tsx`).
  - `DenyRuleEditor`: an action `<select>` from the catalogue, a target `Input` with the action's placeholder and help, and Save / Cancel. The error comes from `agyRuleProblem(\`${action}(${target})\`)` on submit and is shown inline. The editor keeps its row while it's invalid.
  - `BuiltInRules`: the read-only "Built in · 2" group listing `command(agy logout)` and `command(agy login)`. The twins are never shown.
  - `asText` and `readOnly` scopes render `StaticValue`s, as Codex's form does.
- React rules:
  - derive the list from `doc` on render (no mirrored state);
  - editor state is local to `DenyRuleEditor`;
  - use `update(FIELD_PATHS.agyDeny, prev => …)` functional updates;
  - row keys are the rule's index in the file's own list (a bad entry is skipped, as `entriesOf` does);
  - no `useEffect` for derived values.

- [ ] **Step 1: Write the failing tests** (Testing Library):
  - `"the note follows the runner: container vs host copy"`;
  - `"lists stored rules as 'Run a command · command' with the target"`;
  - `"Add → pick Read a file → shows the ~/.ssh placeholder and the files help"`;
  - `"saving command(git push) writes it to antigravity.json"` (the draft's file text);
  - `"a glob target shows 'Use a folder path, not a glob.' and keeps the editor open"` (Review Focus 5);
  - `"Remove takes the rule out"`;
  - `"Built in · 2 lists the two agy rules, without a menu"`;
  - `"unreadable antigravity.json shows the unreadable line and Show in file"` (Review Focus 4);
  - `"read-only scope shows static values and no Add"`.
- [ ] **Step 2: Run** `pnpm vitest run apps/web/src/features/config/antigravity-permissions-form.test.tsx apps/web/src/features/config/permissions-section.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them, plus `codex-permissions-form.test.tsx` (for the moved `EntryMenu`). Then `pnpm --filter @brownie/web exec tsc --noEmit` and `pnpm biome check apps/web/src/features/config apps/server/src/harnesses/antigravity apps/server/src/workspace`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): the Antigravity permissions form`. Open the PR against `feat/agy-5-google-sign-in`.
