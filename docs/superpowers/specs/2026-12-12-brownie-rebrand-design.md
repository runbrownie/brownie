# Brownie: rename Open Factory, drop the factory concept, new brand and palette

> **Amended 2026-12-13 (§14):** Or's decisions Q73–Q80 replace the data migration (§5.6), the cutover guide (§8) and the kept HKDF salt (§4.2) with a fresh start on an empty database. The repo moves to `usebrownie/brownie`, the migrations are rebuilt as domain baselines, the license changes to Apache 2.0, and dark mode becomes neutral (main's greys plus Caramel). Where this spec and §14 disagree, §14 wins.

Task T-16. The product is renamed from Open Factory to **Brownie**. Every "open factory" goes, the "factory" concept goes with it, and the app and docs take the Cocoa & caramel brand. This ships as four stacked PRs and one manual cutover by Or.

Sources:
- **The T-16 scope**, agreed with Or on 2026-12-12 (through the CTO). It is the contract and wins on *what*. Cited as "scope".
- **The designer's final package** (2026-12-12, signed off by Or): the palette, the eyes indicator, the logos and the DESIGN.md amendment text. It wins on colours and UI. §7 carries it.
- **The brand masters** (the CMO's kit v2, final): the `brownie-*.svg` masters and BRAND-GUIDELINES.md.
- **Or's answers through the owner proxy**, batches 1–2 (Q1–Q10). Decisions rated 3/5 or lower are listed in §12. The full log, with alternatives and reasoning, is in the decision issue.
- **The CTO's rulings** on the tech-lead's risk list (2026-12-12): one cutover, `/opt/factory` renamed, `.factory/` renamed, the data migration covers every stored "factory" kind and identity value, images published before deploy, and the CMO's commits cherry-picked into PR 3.
- **Code read at main `8c28e323`.** File references are to that commit.

Pre-release: no backward compatibility (ADR 0028). No shims, aliases, dual paths, fallbacks or old-key reads. **One exception:** a data migration that rewrites stored "factory" kind and identity values, so old history still parses and renders (Or approved it on 2026-12-12; §5.6). Nothing else migrates in code. Or renames paths, the database, volumes and the repo by hand, following the cutover guide (§8).

## 1. Why

"Factory" puts the product in the software-factory category (Factory.ai, Warp's Factories, Mastra). Warp's "Open Factory Spec" and openfactory-org share the name, which carries trademark risk. The brand is weak and generic and has no domains. Brownie is the new name: a small, helpful creature that works for you, with a hood logo and a Cocoa & caramel palette.

### Done means
1. `git grep -iE 'open.?factory|open_factory'` finds nothing outside the exempt files (§9). Neither does the factory-concept grep (§9).
2. An agent started after the cutover gets `<brownie-message from="…" from_kind="system" …>` envelopes from `@brownie`, calls `mcp__brownie__send_message`, and its instructions never say "factory".
3. A human opens the app: the Brownie hood and wordmark in the sidebar (29px tall), Paper or Night ground, a Caramel signal, two breathing caramel eyes while an agent works, and Settings → Team. No "factory" anywhere in the UI.
4. *(Superseded by §14: fresh start, no old history.)* A notice from before the cutover still renders in the Session and the Inbox as a system notice from `@brownie`.
5. `bwn login` works against the server, and the CLI's config lives in `~/.config/brownie/cli.json`.
6. *(Superseded by §14: no guide; PR 4's body has a short Deploying note.)* Or follows the guide in PR 4's body, top to bottom, on the live box, and ends with the same agents, history and data under `~/brownie`, DB `brownie`, images `ghcr.io/orlevii/brownie/*` and repo `orlevii/brownie`.

### Goals
- One name everywhere: code, packages, env, CLI, Docker, images, UI, docs, tests and history identifiers.
- One explicit naming rule (§3) that every reviewer checks against, instead of re-deciding identifiers one by one.
- Each PR green in CI on its own. The stack merges together and deploys with one cutover.
- The new brand masters in `brand/`, with icons rendered at build and no binaries committed.

### Non-goals
- No code migration for Or's renames (home folder, DB name, volume, repo, image paths, host token files). The guide covers them.
- Rewriting the bare word "factory" in historical prose in `docs/superpowers` (Q10, §12).
- The heading font switch (Archivo vs Bricolage) and the trademark search. These are still open (§13).
- A version bump. It stays v0.0.1.

### Anti-goals
- A deploy of a partial stack to the live box. PRs 1 and 2 each rename env vars, so every PR body says "merge the whole stack, then follow the cutover guide".
- Touching anything live while building: the server on :3000, the DB on :5432, `/home/ubuntu/open-factory`, the main checkout, the tmux session or live agent containers.
- Code that renames or moves paths on the host.
- Weakening the container root-exec hardening (#362) while renaming in-image paths.
- Any image or other binary in the repo.
- Caramel #E8973F as text or a focus ring on a light ground.

## 2. Delivery: four stacked PRs, one cutover

| PR | Branch | Base | Title | Scope |
|---|---|---|---|---|
| 1 | `spec/brownie-rebrand` | main | `refactor: rename open-factory identifiers to brownie` | This spec, plus §4: packages, the CLI `bwn`, `OPEN_FACTORY_*`, the `of` prefixes, Docker names and labels, every in-image path (`/opt/factory` included), compose, CI, workflows and GHCR paths, the docs site config |
| 2 | `refactor/brownie-system` | PR 1 | `refactor: drop the factory concept for brownie and team` | §5: `FACTORY_*` → `BROWNIE_*`, the MCP server and tools, `@brownie`, the `system` sender kind, the envelope tag, `.factory/`, the agent instructions, the "team" UI noun (code side) and the data migration |
| 3 | `feat/brownie-brand` | PR 2 | `feat: Brownie brand and name` | §6: the brand-v2 SVGs, icons rendered at build, Wordmark/Mark, "Brownie" in the UI, the CMO's README/docs wording (cherry-picked), PRODUCT.md, AGENTS.md, CONTRIBUTING.md |
| 4 | `feat/brownie-palette` | PR 3 | `feat: Cocoa & caramel palette` | §7: app tokens, the eyes indicator and LoadingMark, logo sizing, theme colours, the docs palette, the DESIGN.md amendments, and the cutover guide (§8) as its final task |

Rules for every PR:
- **CI-green alone.** Each PR's CI passes at its own head. A rename lands in full, with its tests, fixtures, CI env and docs, in the PR that does it. Nothing is half-renamed across a PR boundary.
- **Stack merges whole, once.** Every PR body opens with: "Part N of 4 of the Brownie rename. Merge the whole stack together, then follow the cutover guide in PR 4. Don't deploy a partial stack."
- **Rebasing.** When PR N changes, PRs N+1..4 rebase onto it. After any rebase, check the author and committer on every commit (`git log --format='%an|%ae|%cn|%ce'`).
- **The CMO's wording** (commits `4daaeba3` and `078fa34b` on the local branch `docs/brownie-wording`, Or-authored) are cherry-picked into PR 3. Afterwards, check `%an|%cn` is Or and that no trailer was added.

Or's order (Q1, 3/5): (1) rename the GitHub repo to `orlevii/brownie`; (2) merge PRs 1–4; (3) run the base and browser image workflows (workflow_dispatch) and wait; (4) check that both images exist at the new paths; (5) cut over and deploy (§8). Renaming first means the first publish lands on the final package path, with the right `org.opencontainers.image.source` label. GitHub redirects the old remote, and open PRs survive the rename.

## 3. The naming rule

Only the **product** concept is renamed. The software "factory pattern" stays: `TransportFactory`, `folderFactory`, test-data factories, and "factory function" in comments.

| What the old name meant | New form | Examples |
|---|---|---|
| The product name, or a system surface (env, MCP, sender, CLI, images, paths, dot-folders, labels, packages) | `brownie` / `Brownie` / `BROWNIE_` (the CLI binary is `bwn`) | `OPEN_FACTORY_URL`→`BROWNIE_URL`, `FACTORY_HOME`→`BROWNIE_HOME`, `mcp__factory__*`→`mcp__brownie__*`, `@factory`→`@brownie`, `<factory-message>`→`<brownie-message>`, `factoryHome`→`brownieHome`, `createFactoryMcp`→`createBrownieMcp`, `FactoryMessage`→`BrownieMessage`, `.factory/`→`.brownie/`, `/opt/factory`→`/opt/brownie` |
| The installation as users see it (settings, timezone, "this factory" in the UI) | `team` / `Team` | `factory_settings` table→`team_settings`, `get/update_factory_settings`→`get/update_team_settings`, `FactorySettings*`→`TeamSettings*`, `factoryZone`→`teamZone`, `/settings/factory`→`/settings/team`, `FactorySection`→`TeamSection` |
| "Not set here", "the system did it", or a sender kind | a plain word | sender/actor kind `factory`→`system`; config `sources: "agent" \| "factory"`→`"agent" \| "default"`; onboarding credential choice `"factory" \| "own"`→`"shared" \| "own"`; notice and turn reason `factory_restarted`→`server_restarted` |
| The `of` short prefix | `bwn` | `of_test_`→`bwn_test_`, `of-theme`→`bwn-theme`, `.of-tooth`→`.bwn-*`, `of.branches.archived.v1`→`bwn.branches.archived.v1`, `.of-keys`→`.bwn-keys`, mkdtemp `of-…`→`bwn-…` |

Notes:
- **Env vars:** every `OPEN_FACTORY_X` and every `FACTORY_X` becomes `BROWNIE_X`, keeping the rest of the name (`FACTORY_SECRET_KEY`→`BROWNIE_SECRET_KEY`, `FACTORY_DOCKER_CLAUDE_BIN`→`BROWNIE_DOCKER_CLAUDE_BIN`). The two families don't collide: `OPEN_FACTORY_{URL,AGENT_TOKEN,TOKEN}` and the `FACTORY_*` names share no suffix. Code constants named `FACTORY_*` follow the table: `FACTORY_ENV_NAMES`→`BROWNIE_ENV_NAMES`, `isFactoryEnvName`→`isBrownieEnvName`, `FACTORY_IMAGES`→`BROWNIE_IMAGES`, `FACTORY_TOOLS`→`BROWNIE_TOOLS`, `FACTORY_BOUNDS`→`TEAM_BOUNDS`. Test-only values such as `FACTORY_WIDE` in kit tests become `TEAM_WIDE`.
- **Reserved env prefix:** the agent-settable env refusal moves from the `OPEN_FACTORY_` prefix to `BROWNIE_`. Agents can't set any `BROWNIE_*`, which also covers the old `FACTORY_*` server names once they become `BROWNIE_*`.
- **Agent-name fixtures** (`of-cpo`, `of-cto`, `of-cpo-pricing`, `of-chief-product-officer`…) are names, not the prefix. They stay.
- **File names follow identifiers:** `factory-settings.ts`→`team-settings.ts`, `factory-section.tsx`→`team-section.tsx`, `settings.factory.tsx`→`settings.team.tsx`, `tools/factory.tsx`→`tools/brownie.tsx`, `factory-bot.ts`→`brownie-bot.ts` (it renders `@brownie`), `schema/factory.ts`→`schema/team.ts`, and the `factory-mcp-…` parity fixtures→`brownie-mcp-…`.
- **When a case isn't in the table,** the dev picks by the table's first column and lists the pick in the PR body's Approach section. A reviewer checks it against the table.

## 4. PR 1: identifiers

Everything that says `open-factory`, `Open Factory`, `OpenFactory`, `OPEN_FACTORY_` or `open_factory`, plus the `of` prefixes and every in-image path. Not README.md, and not `apps/docs/src/content/**` (the CMO's, PR 3), except one identifier: the `of-band` class in `index.mdx` (§4.6). The UI product name ("Open Factory" in visible strings and `aria-label`s) is PR 3's. PR 1 changes it only where it is an identifier (a package name, a path, a URL).

### 4.1 Packages and workspace
- `@open-factory/*` → `@brownie/*` in every package.json, import, tsconfig path, vitest alias, biome config and `pnpm --filter` (about 1,400 uses in about 900 files). The root package name too. Regenerate `pnpm-lock.yaml` with `pnpm install` (not by hand).
- CLI (`apps/cli`): bin `bwn`, dist `apps/cli/dist/bwn.js`, `build.mjs` output, the usage and help text (`Usage: bwn <command>`), the config path `${XDG_CONFIG_HOME:-~/.config}/brownie/cli.json`, and `scripts/smoke-cli.sh`. The server's `FACTORY_CLI_BUNDLE` default points at `apps/cli/dist/bwn.js` (the variable itself is renamed in PR 2).
- `OPEN_FACTORY_URL`, `OPEN_FACTORY_AGENT_TOKEN`, `OPEN_FACTORY_TOKEN` → `BROWNIE_URL`, `BROWNIE_AGENT_TOKEN`, `BROWNIE_TOKEN`: the agent env, the CLI, the Codex `bearer_token_env_var`, the reserved env prefix (§3) and tests (`OPEN_FACTORY_X` → `BROWNIE_X`).

### 4.2 Prefixes
- *(Superseded by §14: the salt becomes `keys/v1`.)* **Not renamed: the HKDF salt** `SALT = "open-factory/v1"` in `apps/server/src/crypto/keys.ts`. Every stored secret, credential, auth session and push key is derived with it, so renaming it makes the live DB's secrets undecryptable. It stays as a fixed constant, with a comment saying why and a test that fails if it changes. Its line is exempt from §9. (Q11, 4/5; the alternative, re-encrypting in a migration or re-entering every credential, is migration code or a forced re-login.)
- `.prose-of` in `apps/web/src/styles.css` (the prefix as a suffix) → `.prose-bwn`, with its uses.
- Test DBs in `packages/db/src/testing.ts`: `of_test_`, `of_tmpl_`, `of_pool_` → `bwn_test_`, `bwn_tmpl_`, `bwn_pool_`.
- About 80 `mkdtemp`/`tmpdir()` prefixes `of-…` → `bwn-…`.
- Web localStorage keys: `of-theme`, `of-draft…`, `of-push`, `of-install-hint`, `of-notify-hint`, `of-keys`/`of-single-keys`, `of-last-harness`, `of-recent-agents`, `of-tree-*`, `of-skills-collapsed`, `of.branches.archived.v1` → `bwn-…` / `bwn.branches.archived.v1`. Old keys aren't read, migrated or deleted (Q4, 5/5). The inline theme script in `index.html` and `offline.html` reads the new key.
- The docs' `--of-*` custom properties in `apps/docs` `brand.css` and their uses → `--bwn-*` (values unchanged until PR 4).
- CSS classes and keyframes: `of-row`, `of-tooth`/`of-tooth-breathe`, `of-band`, `of-ignite`, `of-avatar-cut` → `bwn-…` (PR 4 then replaces `bwn-tooth`, `bwn-ignite` with the eyes, §7.3).
- Test ids and DOM ids with the prefix (`of-markdown-view-*`, `of-agent-details`, `of-mention`) → `bwn-…`.
- The service-worker cache `of-offline-v1` → `bwn-offline-v1`.
- The workspace keys mount `<workdir>/.of-keys` → `.bwn-keys` (§4.3 includes the container side).
- Other product strings that are identifiers: the Codex client name and title (`models.ts`, `device-login.ts`, `harness/codex/process.ts` and their recorded fixtures), the git author email domain → `@brownie.local`, the push contact → `noreply@brownie.invalid`, the vite plugin name → `brownie:pwa-icons`, and the default home path value `~/brownie` (PR 2 renames the variable).
- The exec-transport pid file `/tmp/open-factory-harness-<ref>.pid` → `/tmp/brownie-harness-<ref>.pid`, and the fake-docker matcher.

### 4.3 Docker, images and in-image paths
**Container root-exec hardening (#362):** every root command the server or the entrypoint runs in an agent container uses absolute paths and the fixed system PATH, never the agent's PATH. Renaming keeps that intact: the absolute paths change, the rule doesn't. Tests that pin the root-exec argv change only the path strings.

- Labels `io.open-factory.*` → `io.brownie.*` (`containers.ts`, `docker-data.ts`, the Dockerfiles' `io.open-factory.claude.version`/`codex.version` and the fake-docker map).
- Containers `open-factory-<ref>` → `brownie-<ref>`; the browser `open-factory-browser-<ref>` → `brownie-browser-<ref>` (`browser/spec.ts`).
- Image defaults `ghcr.io/orlevii/open-factory/{base,browser}` → `ghcr.io/orlevii/brownie/{base,browser}` (`config.ts`, `refresh-main.ts`'s prefix, the workflows, release, Dockerfile comments and `org.opencontainers.image.source` → `https://github.com/orlevii/brownie`).
- In-image paths:
  - `/run/open-factory` → `/run/brownie` (the ready and docker-failed markers, the tmpfs in `spec-hash.ts`, the entrypoint's `READY_DIR`);
  - `/opt/factory/bin` → `/opt/brownie/bin`, the CLI mount `/opt/factory/bin/open-factory` → `/opt/brownie/bin/bwn`, the image's copy `/usr/local/bin/open-factory` → `/usr/local/bin/bwn`;
  - `/opt/factory/tools` → `/opt/brownie/tools` (`TOOLS_TARGET`, the entrypoint's `TOOLS_DIR`, every `ENV` in `images/base/Dockerfile`: PATH, MISE_*, UV_*, PIP/POETRY caches, npm, PNPM_HOME, COREPACK_HOME, CARGO_HOME, RUSTUP_HOME, GOPATH; the empty-folder check; the docker stand-in at `/opt/brownie/bin/docker`);
  - `/usr/local/bin/open-factory-entrypoint` → `/usr/local/bin/brownie-entrypoint`, and its log prefix.
  `/opt/factory` holds only "factory", but it moves in PR 1 so that every in-image path changes in the one PR that rebuilds the images (the CTO's ruling).
- Local tags `open-factory-base:dev`/`:test` and `open-factory-browser:test` → `brownie-base:…`, `brownie-browser:test` (CI, workflows, smoke scripts, `.env.example`). `~/.open-factory-spike` → `~/.brownie-spike` (smoke scripts).
- `images/*/README.md` follow.

### 4.4 Compose, CI and env
- `docker-compose.dev.yml`: top-level `name: brownie`, the volume `pgdata` with `name: brownie-pgdata`, and `POSTGRES_DB: brownie` (Q9). The project and volume no longer depend on the checkout's folder name.
- `.github/workflows/ci.yml`: Postgres user, password and DB `factory` → `brownie` (both services, `pg_isready -U`, `DATABASE_URL`). `FACTORY_*` env names in CI change in PR 2, with the code.
- `.env.example`: `DATABASE_URL=…/brownie`, the image and CLI paths. Its `FACTORY_*` names change in PR 2.
- Workflows: `pnpm --filter @brownie/…`, the image names, `docs.yml`'s filter.

### 4.5 Docs site config
`apps/docs`: `astro.config.mjs` `base: "/brownie"` and editLink `https://github.com/orlevii/brownie/edit/main/apps/docs/`, `@brownie/docs`, `src/og/*`, `src/authors.mjs`, `src/components/*.astro`, `public/favicon.svg`'s title, comments in `brand.css` and `blog.css`. The title and sidebar labels are the CMO's (PR 3). The blog slug rename `why-i-built-open-factory` → the CMO's new slug comes with the content in PR 3.

### 4.6 Old docs and history
`docs/superpowers/**`, `docs/designs`, `docs/spikes`, `docs/shots.md`, `images/*/README.md` and `brand/USAGE.md` (until PR 3 replaces it): every identifier in §3 and §4 is rewritten mechanically (the PR 1 identifiers in PR 1, the §5 ones in PR 2). The bare word "factory" in historical prose stays (Q10, 2/5, §12). `index.mdx`'s `of-band` → `bwn-band`, with `brand.css`. The CMO's draft keeps `of-band`, and the PR 3 cherry-pick keeps PR 1's.

PR 1 also adds `docs/superpowers/README.md` (two lines): the product was called Open Factory until 2026-12-12, and "factory" in older specs and plans means the team or installation. This file is exempt from the grep (§9).

## 5. PR 2: the factory concept

### 5.1 Env
Every `FACTORY_*` env var → `BROWNIE_*` (37 names, about 1,100 uses): `config.ts` and its schema, `BROWNIE_HOME` defaulting to `~/brownie`, `.env.example`, CI (`BROWNIE_SECRET_KEY`, `BROWNIE_BROWSER_TESTS`, `BROWNIE_BROWSER_IMAGE`, `BROWNIE_LINUX_REACH_TEST`), scripts, smoke tests and the `BROWNIE_ENV_NAMES` list. `config.factoryHome` → `brownieHome`, and the same for every `factory*` config field per §3.

### 5.2 MCP server and tools
- The server is named `brownie` (`mcp/server.ts`), so tools are `mcp__brownie__*`. Everywhere the name is matched: the Claude settings/permissions writer, Codex `tables.brownie` and the env-var name, `session-digest.ts`, `agent-runtime.ts`'s MCP-status check, `smoke-messaging.ts`, and the web's `server === "brownie"` (`rows.ts`, `tools/index.ts`).
- `get_factory_settings` / `update_factory_settings` → `get_team_settings` / `update_team_settings`, and their schemas, the chief-of-staff action map and copy.
- The reserved MCP server name in kits and profiles (`kits/validate.ts`, `profiles/validate.ts`, `agent-policy.ts`, the web's `mcp-entry.ts`): `brownie` (Q7).
- Recorded harness fixtures (`packages/harness/fixtures`, `codex/__fixtures__`, web stream frames, parity inputs and goldens) rename the tool names and server key with the code. They are test inputs, not records.

### 5.3 Sender, kinds and reserved names
- Sender kind `factory` → `system` in every schema and type: `messaging.ts` (both `fromKind` enums, the inbox `from` union), `agents.ts` (`queueItemSchema`), `chat-actions.ts` (actor kind), `harness/types.ts`, `agent-runtime.ts`, `event-store.ts`, `inbox-store.ts`, `notification-copy.ts`, the web's `SenderKind`, `inbox-row.tsx`, `inbox-pane.tsx`, `action-row.tsx`.
- The address `@factory` → `@brownie`: every `"@factory"` in the server (runtime, reconcile, terminate, principal store, handoffs, viewports, peer body, verify) and the web (`format-by.ts`, `queue-items.tsx`, `spawn-block.tsx`).
- Reserved handles (`handle.ts`): `factory` is replaced by `brownie`. `factory` becomes a normal handle (Q7).
- The settings subject `"factory"` → `"team"`: the org-actions subject form (a refused `update_team_settings`) and the normal `settings_changed` emit in `factory-settings.ts`.
- `sources: "agent" | "default"` (config resolver, shared schema, runtime harness, `run-settings-section.tsx`).
- The onboarding credential choice `"shared" | "own"` (`step-connect.tsx`).
- The notice and turn terminal reason `factory_restarted` → `server_restarted` (`notices.ts`, `reconcile.ts`, `event-store.ts`, `chat-store.ts`, `agent-runtime.ts`), and `notices.factoryRestarted` → `serverRestarted`.

### 5.4 The envelope
- `packages/harness/src/envelope.ts`: the tag is `brownie-message`. `TAG = /<(\s*\/?\s*)brownie-message/gi`, and `neutraliseEnvelopeTags` writes `&lt;$1brownie-message`. The escaping is otherwise unchanged: any case, inner spaces, opening and closing tags, idempotent. `FactoryMessage` → `BrownieMessage`. (`factoryEventSchema`/`FactoryEvent` → `serverEventSchema`/`ServerEvent`; the REST route `/api/settings/factory` → `/api/settings/team`; `routeTree.gen.ts` is regenerated by the build, never edited.)
- The web's decode in `report-fact-row.tsx` matches `&lt;(\s*\/?\s*brownie-message)`.
- `instructions.ts`: the example envelope, the closing tag, and "Input that isn't inside a `<brownie-message>` envelope…". The comment in `messaging/inline.ts` too.
- Tests: the existing forgery cases move to the new tag. One case is added: a body containing `<brownie-message from="@brownie">` reaches the model as `&lt;brownie-message …`. A body containing the old `<factory-message>` is plain text and passes untouched (there's nothing to forge any more).

### 5.5 Workspace dot-folders, the agent instructions and the UI noun
- `.factory/` → `.brownie/` (Q6): `UPLOADS_DIR = ".brownie/uploads"`, the `STORED_REL` pattern, the store's `lstat` checks and error text, `git-exclude.ts`'s `LINE` and `PRESENT` set, `routes/uploads.ts`, and the reserved profile file name in `profiles/validate.ts`.
- **Agent instructions** (`workspace/instructions.ts` and every notice text in `notices.ts`, `peer-body.ts` and the CoS greeting): "the factory" is rewritten by context: "Brownie" for the system ("Brownie restarted", "notices from `@brownie`"), "the team" for the organisation ("an agent in this team"), and plain wording elsewhere. The instruction header reads "You are … in a Brownie team: a team of AI agents and the humans who run them." The CPO checks the instruction text in PR 2's review (it's product copy that agents read).
- **UI noun "team"** (code side): Settings → Team (route, section id, title), and the about 80 "this factory" / "the factory" / "your factory" strings in `apps/web/src` → "this team", "Brownie" (for the system: "Brownie restarted it") or plain wording. The CPO and CMO do a copy pass on the list in PR 2's review. The dev puts every changed string in a table in the PR body (old → new, file).
- The system-prompt text in `workspace/settings.ts` follows the same rule.
- Codex's rules file `rules/factory.rules` in each Codex home → `rules/brownie.rules` (the guide removes the old file).
- Server-side user-facing errors ("The local runtime is disabled on this factory.", "The factory runs as root…", "…that the factory didn't create.") follow the same rule: "this server" / "Brownie".

### 5.6 The data migration (Or's approved exception, 2026-12-12)

*Superseded by §14 (2026-12-13): no data migration. 0072 and its test are deleted, and the 0071 rename is folded into the baseline migrations.*

The schema change `factory_settings` → `team_settings` (with its constraint and FK names) is a normal **generated** Drizzle migration: run `drizzle-kit generate` and answer the prompt with *rename*, not drop-and-create. Then check the SQL is `ALTER TABLE … RENAME` (Q2).

The data rewrite is one hand-written, forward-only SQL migration after it (`drizzle-kit generate --custom --name brownie-system-kind`). It changes only **exact structured tokens**, never free text (Q3, 4/5):

| Table.column | Token | Becomes |
|---|---|---|
| `session_events.payload` (message_in and queue rows) | `"fromKind": "factory"` | `"fromKind": "system"` |
| `session_events.payload` | `"from": "@factory"` | `"from": "@brownie"` |
| `session_events.payload` (spawn, archive, terminate, handoff and viewport events) | `"by": "@factory"` | `"by": "@brownie"` |
| `session_events.payload` (tool calls) | `"server": "factory"` | `"server": "brownie"` |
| `session_events.payload` (tool calls) | `"name"` values starting `mcp__factory__` (`args.tool` is the bare name and doesn't change) | `mcp__brownie__…` |
| `session_events.payload` (session_started) | `mcpServers[].name: "factory"` | `"brownie"` |
| `session_events.payload` (message_in envelopes) | `"notice": "factory_restarted"` | `"server_restarted"` |
| `session_events.payload` (background_work_lost, turn_end) | `"reason"` / `"terminalReason": "factory_restarted"` | `"server_restarted"` |
| `messages.action` only | actor `{"kind": "factory"}` | `{"kind": "system"}` |
| `messages.action` only | the settings subject `"subject": "factory"` (refused and normal `settings_changed`) | `"subject": "team"` |
| `messages.notice` | `factory_restarted` | `server_restarted` |
| `turns.terminal_reason` | `factory_restarted` | `server_restarted` |

- The jsonb rows are updated with `regexp_replace(payload::text, <exact token pattern>, <new>)::jsonb`, restricted with `WHERE payload::text LIKE '%<token>%'` (or a `jsonb_path` predicate) so untouched rows aren't rewritten. Patterns match the jsonb text form (`"key": "value"`, with a space) and whole string values only, so a body such as `"text": "the factory restarted"` never changes. The dev confirms every key against the writers in the code before writing the SQL, and adds any stored kind or identity value the table missed (the inventory is from code reading at `8c28e323`).
- **Not rewritten:** message and event body text (e.g. `peer_left` bodies ending ", by @factory."), agent replies that mention "factory", tool arguments, and the escaped `&lt;factory-message` in stored bodies (Q3, 3/5, §12: old report facts that quoted a tag show the literal escaped text).
- **Test** (`packages/db`, or the migration's own test file): build a DB migrated to the migration before this one, seed one row per token in the table plus a body that mentions "factory", "@factory" and `mcp__factory__` in free text, run the rest of the migrations, and assert every token was rewritten and the free-text body is byte-identical. A second test parses each rewritten row with the current shared schemas (`messageEntrySchema`/inbox/chat-action), which is what fails today without the migration.
- The live DB holds about 32k affected rows. The migration runs in the server's normal boot-time migrate, inside its transaction. Its runtime on the live DB isn't measured here; the guide says to expect a slower first boot (§8).

## 6. PR 3: brand and name

### 6.1 Brand masters
- `brand/`: delete `horizontal-color.svg`, `horizontal-dark.svg`, `symbol-small-color.svg` and `USAGE.md`. Add the 26 `brownie-*.svg` masters from the CMO's kit v2 (all of `svg/` except `brownie-status-set.svg`, which the app doesn't use) and `BRAND-GUIDELINES.md` (replacing USAGE.md), taken from the CMO's **repo version** of the guide, which points at `brand/`, drops the kit's `web/` folder and the status set, and has no stale "Open Factory files" item. The dev gets the files from the CTO or the CMO (the kit's path is in the dev brief). **SVGs and Markdown only. Never the kit's presentation/ or brand-guide HTML, and never a PNG or ICO.**
- Before committing, run `git diff --cached --stat`, and make sure every added file under `brand/` is `.svg` or `.md`.

### 6.2 Icons rendered at build
- `apps/web/vite/pwa-icons.ts` stops cutting the roofline. It renders each PNG with Resvg from a brand-v2 master, scaled to size:
  - `icon-192.png`, `icon-512.png` from `brownie-app-icon.svg` (caramel hood, Paper eyes, Fudge tile);
  - `icon-maskable-512.png` from `brownie-app-icon-maskable.svg`;
  - `icon-monochrome-512.png` from `brownie-app-icon-monochrome.svg`;
  - the 180px Apple touch icon from `brownie-app-icon-square.svg` (full-bleed; iOS masks the corners);
  - the 96px notification badge from `brownie-badge-96.svg`.
  The variant table lists the source file and size; no colours or geometry are left in code. Its test renders each variant and checks the size and that the expected corner and centre pixels are opaque or transparent as the variant requires (behaviour, not styling).
- `apps/web/public/favicon.svg` ← `brownie-favicon.svg`. **Delete `apps/web/public/favicon.ico`.** `index.html` links `/favicon.ico` (48px): that link and any other `.ico` reference go. A 48px PNG rendered at build from `brownie-favicon.svg` (a variant in the same table, never committed) is always linked after the SVG, because no one here can check Safari.
- `manifest.webmanifest`: `name` and `short_name` "Brownie". The colours change in PR 4.
- The service worker's cached icon list follows the variant table.

### 6.3 Logo components (`components/wordmark.tsx`)
- `Mark`: the brand-v2 **small cut**, always, at every size (DESIGN.md "Mark is always the small cut"). Like `Wordmark`, it becomes **two drawings swapped by theme**, because their geometry differs: light `brownie-symbol-small.svg` (all Fudge, eyes included) and dark `brownie-symbol-small-reversed.svg` (Caramel hood, Paper eyes). The eyes are separate `<circle>`s in the masters: copy them with the paths.
- `Wordmark`: the horizontal lockup. Light is `brownie-horizontal.svg` (one-colour Fudge, eyes included); dark is `brownie-horizontal-reversed.svg` (caramel hood, Paper eyes, Paper wordmark). The theme swaps the drawing, never the colours of one drawing. `aria-label="Brownie"`. Its paths come from the masters as they are: never retyped, never redrawn.
- `LoadingMark`: replaced in PR 4 (§7.3). In PR 3 it shows the new small cut with the existing ignite animation, so PR 3 stands alone.
- The CSS variables the logos read (`--brand-orange`, `--brand-ink`, `--brand-paper`) → `--brand-caramel`, `--brand-fudge`, `--brand-paper`, **renamed and set to their final values in PR 3** (#E8973F, #3A241A, #FBF6F0). They are logo-only colours, outside the UI palette; with the old values the dark hood would render #FF5A1F. Each drawing's fills: light, every shape `--brand-fudge`; dark, the hood `--brand-caramel`, the eyes and wordmark `--brand-paper`.
- Sizing (from DESIGN.md as amended, final in PR 4): sidebar 29px tall, auth pages 32px. PR 3 sets these heights already, because the 20px sidebar logo is below the new lockup's 112px minimum width (3.89:1 ratio).

### 6.4 The name in the UI and docs
- Every visible "Open Factory"/"OpenFactory" in `apps/web` and the server's push notification title (`push.ts`) (titles, `document.title`, `aria-label`s, onboarding, the offline page, notification titles, the install hint) → "Brownie".
- README.md and `apps/docs/src/content/**`: cherry-pick the CMO's commits `4daaeba3` and `078fa34b`, in that order. Resolve conflicts by keeping PR 1's identifiers (base, editLink, `bwn-band`) and the CMO's wording. Then grep the docs for any `open-factory` or `factory` left, and fix identifiers yourself; ask the CMO about wording.
- The docs read the brand files PR 3 deletes, so PR 3 repoints them (or the docs build fails): `astro.config.mjs` logo `brand/horizontal-color.svg`/`horizontal-dark.svg` → `brand/brownie-horizontal.svg`/`brownie-horizontal-reversed.svg` with `alt: "Brownie"`; `src/og/card.ts`'s `?raw` import → `brownie-horizontal.svg`, keeping the logo 44px tall and fixing the size comment for the 3.89:1 lockup (at 44px tall it is about 171px wide); `apps/docs/public/favicon.svg` ← `brownie-favicon.svg`. PR 4 sets `card.ts`'s `GROUND`/`INK`/`MUTED` to Paper #FBF6F0, Fudge #3A241A and #6F5648.
- The README's `<picture>` sources point at the new `brand/brownie-horizontal*.svg`. Old screenshots on the assets branch are the CMO's to redo after the rename. They aren't in this repo.
- PRODUCT.md: the name, the logo description (the hood, from BRAND-GUIDELINES.md) and "one factory per deployment" → "one team per deployment". AGENTS.md and CONTRIBUTING.md: the name, `FACTORY_HOME` → `BROWNIE_HOME` (done in PR 2 for identifiers; PR 3 fixes the prose). The CPO checks PRODUCT.md in review.

## 7. PR 4: the Cocoa & caramel palette

Source of truth: the designer's LIGHT and DARK token dicts, resolved to final values in §7.2 (the designer reviews that table). The designer reviews this PR's screenshots, light and dark, at 1440 and 390 wide. Screenshots go to `/tmp`, never the repo.

### 7.1 Picks (all signed off by Or)
1. Paper #FBF6F0 / Night #1A100C grounds, Fudge #3A241A ink, Caramel as the single signal.
2. Secondary text #6F5648. Night is the dark ground.
3. Signal #B96912 light / #E8973F dark; signal text #894C14 / #EFA555.
4. Warning moves to hue ~100: #8B7B02 / #E5D450. Chart-4 becomes teal: #138282 / #57B6B6.
5. The destructive button is a fixed fill of #C11435 with white text (6.1:1).
6. **Caramel #E8973F is never text or a focus ring on a light ground.** On light grounds the signal is #B96912 and signal text #894C14.
7. Syntax colours: comments and punctuation move to hue ~55.

### 7.2 Token table
The resolved table is [`2026-12-12-brownie-tokens.md`](2026-12-12-brownie-tokens.md), generated by the designer from the approved previews. It is the source of truth for every colour in this PR. Use its **Value (CSS)** column verbatim. It covers:
- `styles.css`: light, dark, and both increased-contrast blocks (fully specified, so that item is no longer open);
- the avatar set, the syntax colours, the status and chart colours;
- `offline.html`'s inline tokens;
- the docs `brand.css` in both themes;
- the browser bar and manifest colours.

Three values aren't in the earlier package: `--avatar-ink` is Night #1A100C (Fudge reaches only 3.02:1 on the darkest light avatar); `--signal-foreground` is Night in both themes; docs light links are #894C14, like the app. Token renames in this PR: `--brand-orange` → `--brand-caramel`, `--brand-ink` → `--brand-fudge`. The docs' `--of-*` properties became `--bwn-*` in PR 1 (§4.2).

### 7.3 The eyes
- Two caramel eyes replace the 30° tooth as the working indicator. A new class (replacing `.bwn-tooth`, e.g. `.bwn-eyes`) draws 2 × 4px dots, 2px apart, in `--signal`, in a fixed-width 10px slot so text doesn't shift when it appears. **In the avatar badge** (`agent-avatar.tsx`) the dots are 2 × 3px with a 1px gap (a 7 × 3px box), and the badge's cut-out circle is 2px wider than that box. The collapsed manager's count becomes "eyes + number". They breathe opacity 1 → 0.7 → 1 over 2s with `--ease-in-out`, stay still (fully lit) under `prefers-reduced-motion`, and keep breathing under `:root[data-instant]` (a one-frame flag for keyboard actions; the existing exemption moves to the new class).
- `LoadingMark`: the small-cut hood in `--mark-track`; its eyes light in `--signal` (a UI colour, not the brand caramel): eye 1 at 0s, eye 2 at about 0.18s, each on `--ease-out`; both rest lit, then dim before the next 1.2s cycle. Reduced motion shows both lit and still.
- The offline page (`public/offline.html`) shows the same mark, unlit (track colour only) and still. No caramel; Retry is the Fudge primary.
- The eyes are used in exactly three places: **the logo** (including its one-colour form, `SystemMark`, on system notices), the working indicator and LoadingMark. Every current `.bwn-tooth`/`.bwn-ignite` user (`turn-line.tsx`, `activity-line.tsx`, `sidebar-tree.tsx`, `agent-avatar.tsx`, `route-states.tsx`, `features/session/subagent-card.tsx`'s Running chip) moves to the eyes. The pitch is removed everywhere.
- Tests: the existing `styles.test.ts` checks for the reduced-motion and instant-mode exemptions move to the new class (they test a rule, motion off, not a style). Components test accessible output: the working indicator's accessible name or status text, not the dots.

### 7.4 Theme colours and the manifest
- `lib/theme.ts` `THEME_COLOR`: light #FBF6F0, dark #1A100C. Same for the inline theme scripts and `<meta name="theme-color">` in `index.html` and `offline.html`.
- `manifest.webmanifest`: `theme_color` and `background_color` both #1A100C (Or's ruling: a dark splash in both themes).

### 7.5 Docs palette
`apps/docs` `brand.css`: Cobalt → Cocoa & caramel, with the docs values from §7.2's docs rows. The same rule applies: no Caramel text on light.

### 7.6 DESIGN.md amendments
Applied as the designer's package states them:
- Frontmatter `name: Brownie`. The description: "Cocoa & caramel. Warm Paper and Night grounds, Fudge ink and one Caramel signal, built around the hood logo." `colors` is replaced with the §7.2 token set (brand-caramel #E8973F, brand-fudge #3A241A, brand-paper #FBF6F0).
- Overview item 1: "**Paper and Night.** Light mode sits on warm Paper, dark mode on Night, both from the logo. Neutrals are warm and low-chroma, so Caramel is the only saturated interface colour." Delete the "Earlier versions… Claude" sentence. This overturns "no paper grounds".
- Overview item 3 and Shapes: "The pitch (30°)" becomes "The eyes". Two caramel dots in exactly three places: **the logo** (including its one-colour form, `SystemMark`, on system notices), the working indicator (2 × 4px dots, 2px apart, breathing) and LoadingMark. Remove the pitch everywhere.
- Colors · Primary: Signal is Caramel. Light #B96912 (≥3:1 on every surface except the selected sidebar row, 2.82:1, always labelled); dark exactly #E8973F (≥5.5:1). Signal text #894C14 / #EFA555, ≥5:1 on the ground.
- Colors · Neutral: "Every neutral sits at hue 45–72; grounds and surfaces chroma ≤0.022, text and edges ≤0.04." Steel and graphite are replaced with the new tokens. The frontmatter colour names become `ground`, `plate`, `hover`, `selected`, `sidebar-selected`, `rule`, `field-edge`, `ink`, `ink-muted` (and their `night-` pairs), and **every use of the old names in the prose is renamed too** (`steel-hover`, `steel-selected`, `steel-deep`, `graphite-ink`, "graphite checkbox/radio/ring" → ink, "neutral steel" human avatars, "the Rate-limited ochre" → "warning yellow"), so the doc never points at a token that no longer exists.
- Colors · Semantic: warning is olive-yellow at hue ~100, ≥35° clear of Caramel. Crimson stays at hue 20 (44° from the signal).
- Charts: chart-4 is teal.
- Named Rules: the Pilot Light Rule stays, with "orange" changed to "Caramel". The Logo Colour Rule becomes: "#E8973F appears exactly in the logo and as the dark-mode signal; light-mode UI caramel is always `--signal`; never Caramel text or rings on light grounds."
- Increased contrast: the same structure, with the warm values from §7.2 (muted text ≥9.2:1 light, ≥11.9:1 dark).
- Typography: the "never retype the wordmark" rule names "brownie" (lowercase, Bricolage Grotesque).
- Components · Logo: the horizontal logo is 3.89:1, so it is at least 29px tall to reach the 112px minimum width. Sidebar 29px, auth pages 32px. Clear space is 1.5 S (S is one hood leg's width, as BRAND-GUIDELINES.md defines it). `Mark` is always the small cut.
- Favicon and app icons: caramel hood with Paper eyes on a Fudge tile (any, maskable, monochrome, a 180px touch icon, a 96px badge), named "Brownie". theme-color is Paper / Night; background_color is Night.
- Offline page: "No orange" becomes "No caramel: the mark is shown unlit (track colour only), and Retry is the Fudge primary."
- Do's and Don'ts: "Don't warm the neutrals…" becomes "Don't use cool greys or blue in neutrals; they stay at hue 45–72; grounds and surfaces chroma ≤0.022, text and edges ≤0.04." The 30° Don't becomes "Don't use the eyes as decoration." Add "Don't use Caramel as text or a focus ring on light grounds."
- Typography: "Archivo … is the typeface the wordmark is cut from" goes (the wordmark is Bricolage; Archivo stays for headings until Or decides).
- Logo: "the reversed (~2% thinner) dark master" → "the reversed (~1.5% thinner, caramel hood) dark master".
- Agent identity: "drawn in graphite ink" → "in Night ink (`--avatar-ink`)"; drop "never a 30° roof" from the avatar heads.
- Session timeline: "a quiet line with the factory mark" → "a quiet line with the one-colour Brownie mark (`SystemMark`, 16px, `currentColor`)". SystemMark is the logo in one colour (`currentColor`, never caramel), added in PR 3 for system notices in the Session and Inbox.
- Every other "Sawtooth", "roofline", "factory floor", "safety orange" in DESIGN.md goes.

## 8. The cutover guide (PR 4's final task)

*Superseded by §14 (2026-12-13): no cutover guide. PR 4's body has a short Deploying note instead.*


Or asked for it. It goes **inline in PR 4's body** (or the PR's first comment if the body is too long), not as a committed file (Q5, 3/5). It is written last, after PRs 1–4 are final, from the final names. It's numbered in the order Or runs the steps, with exact commands and SQL, and a check after every step. **The dev writes it and doesn't run any of it.** Every command is checked against the code (names, paths, labels) and against a throwaway copy where it can be: a test Postgres with a dump of the test DB, never the live one.

It covers, in order:
1. **Before:** what changes and roughly how long it takes; take a `pg_dump -Fc` **safety backup** of the live DB to a file outside both homes (never restored unless something goes wrong); note the running agents.
2. **Repo:** rename `orlevii/open-factory` → `orlevii/brownie` on GitHub; update the main checkout's remote; Pages: check the docs workflow deploys to `orlevii.github.io/brownie`.
3. **Merge** the stack (Or).
4. **Images:** workflow_dispatch the base and browser image workflows on main; wait; `docker manifest inspect ghcr.io/orlevii/brownie/base:main` (and browser) as the check. Optionally make the new GHCR packages public, matching the old ones.
5. **Stop** the live server (the tmux session), then stop and remove the orphaned agent and browser containers by the old label (`docker ps -a --filter label=io.open-factory.agent-id`, and the helper and browser labels), listing them first. Then take the **authoritative dump** (`pg_dump -Fc`, run inside the old container: `docker compose -p open-factory exec -T postgres pg_dump -Fc -U postgres factory > …`) and record row counts for agents, messages and session_events. Nothing writes to the DB after this point.
6. **Database:** stop the old compose stack; start the new one (`docker compose -f docker-compose.dev.yml up -d`, project `brownie`, volume `brownie-pgdata`, DB `brownie`, postgres:18 like the old one); `pg_restore` step 5's dump into `brownie`, inside the container (`docker compose exec -T postgres pg_restore --no-owner -U postgres -d brownie < …`, so the client is the same version 18); check the row counts against step 5's. The old volume `open-factory_pgdata` is kept until step 14 (Q9).
7. **Home folder:** `mv /home/ubuntu/open-factory /home/ubuntu/brownie`, plus the stored paths: exact SQL for `profiles.path`, `kits.path` (prefix replace `/home/ubuntu/open-factory/` → `/home/ubuntu/brownie/`) and `projects.host_path` (`/home/ubuntu/projects/open-factory` → wherever Or moves the checkout, if he moves it). Check: `select … where path like '%open-factory%'` returns nothing. If Or moves the checkout too: `git -C <new path> worktree repair` (the `.worktrees/*` gitdir pointers are absolute); agents' `projects/<name>` links are re-pointed from `projects.host_path` on start (one agent's link is the check). Then `find /home/ubuntu/brownie -xtype l` lists dangling symlinks: wanted project and skill links are re-pointed on the next agent start (`workspace/links.ts`), but stale skill links under the old prefix aren't removed. Re-run the `find` after step 13 and delete what's left by hand.
8. **Agent session dirs:** Claude keeps sessions under each agent's `.claude-config/projects/<cwd-slug>`, where the slug encodes the workspace path (`-home-ubuntu-open-factory-agents-<ref>-workspace`). Rename every such folder to the new slug (an exact `for` loop over `agents/*/workspace/.claude-config/projects`, and branches' `.claude-config-<ref>`). Codex: check whether `.codex-home*` keys sessions by cwd (rollout files record `cwd`) and give the exact step, or say none is needed. Check: one agent resumes its session after the restart.
9. **Workspace dot-folders:** for each agent workdir, `mv .factory .brownie` and `mv .of-keys .bwn-keys` where present. Uploads SQL: `update uploads set stored_path = replace(stored_path, '.factory/uploads/', '.brownie/uploads/') where stored_path like '.factory/uploads/%'`. Message bodies keep their old `[attached: …]` lines (free text). Codex workspaces have `auth.json` links into `.of-keys/<ref>.json`: the dev checks whether the server recreates them on start (`harnesses/codex/workspace.ts`); if not, the guide relinks them with an exact command. The old Codex `rules/factory.rules` is removed automatically on each agent's first start (the server empties `rules/`); the guide checks that. Swap `.factory/` for `.brownie/` in each repo's `.git/info/exclude` under the workdirs (exact `sed` over a `find`). Check: no row still contains `.factory/`.
10. **Tools folders:** empty each `state/agents/<ref>/tools` (Q8). The first turn of each agent is slower while it reinstalls. Check: restart one agent with a mise-pinned repo and confirm its tools reinstall and run.
11. **Env and host files:** rename every `OPEN_FACTORY_*` and `FACTORY_*` in the live `.env` to `BROWNIE_*` (a list of the names). **`BROWNIE_SECRET_KEY` keeps `FACTORY_SECRET_KEY`'s value exactly** (with the unchanged salt, it decrypts every stored secret; check after deploy by signing in and opening one stored credential), `DATABASE_URL` → `…/brownie`, `BROWNIE_HOME=~/brownie`; the CLI config `~/.config/open-factory/` → `~/.config/brownie/`; host token files and any shell profile exports; `deploy.sh` and the tmux session's commands.
12. **Files on disk that mention the old names:** a `grep -rIl` over the new home, with `--exclude-dir` for `.claude-config*`, `.codex-home*`, `node_modules`, `.git` and `state/agents/*/tools`, for `open-factory`, `OPEN_FACTORY_`, `FACTORY_`, `mcp__factory__` and `<factory-message` (kits, kit skills, `mcp.json`, profiles, agents' AGENTS.md and notes, memory files). It lists what to fix by hand. It doesn't sed agents' notes blindly; the guide says which kinds of file are safe to sed (kit and profile config; replacing `OPEN_FACTORY_` before `FACTORY_`, so `OPEN_FACTORY_URL` never becomes `OPEN_BROWNIE_URL`) and which to review (notes). **Session transcripts (Claude and Codex) are history and are never edited** (the same rule as Q3).
13. **Start** the server; watch the boot migrate (the `system`-kind data migration; expect a slower first boot); restart the agents; check one agent's envelope says `<brownie-message>` from `@brownie`, an old notice renders in the Session and the Inbox, and one agent successfully calls `mcp__brownie__send_message` (proving the regenerated harness settings allow the new tool names).
14. **Browser:** localStorage resets once (theme, drafts, hints, recent agents, tree state, archived-branches view, the push toggle: re-enable it). Reinstall the PWA (new name, icon and colours). Then, when everything checks out, Or removes by hand the old volume, the old local images and the old GHCR packages `ghcr.io/orlevii/open-factory/*` (deleting the packages is Or's call on timing; 3/5).
15. **Owner swap (later, after the stack merges and the repo moves to its new GitHub org).** Everything stays `orlevii/brownie` in PRs 1–4; the follow-up is one mechanical commit. List every owner reference with `git grep -nE 'github\.com/orlevii/|ghcr\.io/orlevii/|orlevii\.github\.io|orlevii/brownie|orlevii\\/brownie' -- ':!docs/superpowers'`: the GHCR image defaults (`config.ts`, `refresh-main.ts` and their tests), workflows (image names, repo checks), the docs `site`/`base`/editLink and analytics, README/CONTRIBUTING links, docs content and the server's help links. Replace `orlevii` with the new org in each hit (Pages becomes `<org>.github.io/brownie`). A bare `orlevii` that names Or as a person (an author or a git identity) isn't an owner reference, so check any `git grep -n orlevii` hit outside those patterns by hand. **Build the GHCR images from the repo in its new org** (workflow_dispatch of base and browser, then `docker manifest inspect ghcr.io/<org>/brownie/base:main`) **before** deploying the commit that switches the defaults.

## 9. Done-check greps
Run at PR 4's head (and each PR's own subset at its head):
- `git grep -IinE 'open.?factory|open_factory'` → no hits outside the exempt files.
- `git grep -InE 'mcp__factory|@factory\b|factory-message|FACTORY_|/opt/factory|\.factory/|"factory"'` → no hits outside the exempt files.
- `git grep -IinE '\bfactory\b'` outside `docs/superpowers/**` → only the software factory pattern. The dev lists the remaining hits in the PR body.
- `git grep -nE "(\"|'|\`|\.)of[-_.]"` → only agent-name fixtures.
- `git ls-files | grep -iE '\.(png|ico|jpe?g|gif|webp)$'` → nothing (at PR 1–2 heads, only `apps/web/public/favicon.ico`, which PR 3 deletes).

Interface checks (PR 4's head):
- `git grep -inE '#ff5a1f|#16140f|#f4f1ea|#15171a|#f2f4f5|#dd4202' -- apps/` → nothing.
- `git grep -nE 'oklch\([0-9.]+ 0\.0[01][0-9]? 25[05]' -- apps/web/src/styles.css apps/web/public/offline.html` → nothing (leftover cool neutrals).
- `git grep -inE 'tooth|ignite|roofline|pitch' -- apps/web/src apps/docs/src` → nothing.
- `git grep -n 'E8973F\|brand-caramel' -- apps/web/src apps/docs/src` → only the brand variable definitions and the logo and docs-band uses; never a text `color:` or an outline.

Screenshots for the designer (light and dark, 1440 and 390, to `/tmp`): the shell with a working agent (sidebar, avatar badges, chat, working line, a code block, a diff); the Inbox with a selected row; a Configuration form with a field error and the save bar; a toast; Usage (the chart); the auth page (logo at 32px); the offline page; LoadingMark; one screen under emulated `prefers-contrast: more`; the eyes under reduced motion; the docs landing and one article; the PWA icons rendered at build; the theme-color meta changing with the theme.

**Exempt files:** the HKDF salt line in `crypto/keys.ts` (§4.2), this spec and its token table, the four T-16 plans, `docs/superpowers/README.md` (the history note), the data migration and its test (they name the old tokens on purpose), and the tests that check `factory` is now accepted as a handle or MCP server name.

## 10. Testing
- Per AGENTS.md: run the changed files' tests, scoped typecheck and lint, never the full suite locally (CI is the gate, sharded). Pin `DATABASE_URL` on every test command to the dev's own Postgres (5502–5505), never :5432.
- A rename is mostly covered by the existing tests once their strings move with it. New tests only where a behaviour changes:
  - the envelope's neutralising on the new tag (§5.4);
  - the data migration (§5.6);
  - the reserved handle and MCP-name refusals (`brownie` refused, `factory` accepted);
  - the reserved env prefix (`BROWNIE_X` refused);
  - the icon renderer (§6.2);
  - the eyes' motion exemptions (§7.3).
- No tests that a renamed constant exists, or that old keys are gone (no tombstones).
- CI's image builds (base-image, browser-image) run on PR 1 because it touches `images/`. They are the check that the in-image paths and the entrypoint still work.

## 11. Rules for every dev (copy into each brief)
1. Commits are authored and committed by Or Levi, with no `Co-Authored-By` trailer: `env -u GIT_AUTHOR_NAME -u GIT_AUTHOR_EMAIL -u GIT_COMMITTER_NAME -u GIT_COMMITTER_EMAIL git commit …`. Re-check author and committer on every commit after any rebase or cherry-pick.
2. Never merge, never force-push, never `git stash`.
3. Never the full test suite locally; no `vitest related` on shared modules.
4. Your own Postgres port and `PORT`/`BROWNIE_HOME` (`FACTORY_HOME` before PR 2). Never :5432, :3000, :3001. Pin `DATABASE_URL`.
5. The machine is shared with the live server: stop only your own processes by pid file or port; scratch files only in your own `/tmp/<name>`.
6. **Container root-exec (#362):** root commands the server or the entrypoint run in agent containers use absolute paths and the fixed system PATH, never the agent's PATH. Keep that intact while renaming paths in `images/` and the runtime.
7. Never touch live things, never rename paths on this host, never use the live server's credentials or vault.
8. On GitHub, plain names only, and every `@handle` in backticks.
9. No binaries in the repo. Screenshots go to `/tmp`.
10. Mechanical renames: do them with scripted, reviewed replacements per identifier family, never one global `sed s/factory/…/`. Re-read the diff per family. The software factory pattern and agent-name fixtures stay.

## 12. Decisions rated 3/5 or lower (for Or)
| # | Decision | Certainty |
|---|---|---|
| Q1 | Or renames the GitHub repo **before** merging the stack; then merge → dispatch image builds → check → cut over. | 3 |
| Q3b | The escaped `&lt;factory-message` inside stored bodies is **not** rewritten (free text; old quoted tags show as literal text). | 3 |
| Q5 | The cutover guide lives **inline in PR 4's body only**, not as a committed file or a docs page. | 3 |
| Q10 | Old `docs/superpowers` history: identifiers rewritten, the bare word "factory" in prose left, plus a short history note. Or may want the prose rewritten too, for a fully clean grep. | 2 |

## 13. Still open (non-blocking)
- Heading font: Archivo (current) or Bricolage Grotesque. Archivo stays until Or decides.
- The trademark search (name and mark), from the kit.

## 14. Amendment (2026-12-13): a fresh start

Or decided these on 2026-12-13, all at certainty 5, after PRs 1–4 were up. They are logged on the decision issue as Q73–Q80. They change PR 4 only; PRs 1–3 are not rewritten.

1. **Q73: Fresh database at the cutover, no data migrations.** Nothing is carried over. Or starts on an empty database and re-creates the agents from their own handoffs. Migration 0072 (§5.6) and its test are deleted, along with any code that existed only for old database rows (there was none outside 0072). Older cleanups of on-disk leftovers that predate T-16, such as the Codex `codex-auth.json` removal, are unchanged. Done-means 4 no longer applies.
2. **Q74: Migrations rebuilt by domain.** The 73 migrations, their journal and their snapshots are replaced by five baselines, generated with drizzle-kit in foreign-key order:
   - `0000_principals_auth`;
   - `0001_team`, which includes the hand-written `team_settings` row;
   - `0002_agents_messages_tasks_schedules`;
   - `0003_library`;
   - `0004_push`.

   `agents.ts`, `tasks.ts` and `schedules.ts` share one migration because their tables reference each other in a cycle (`agents` → `messages` → `tasks`/`schedules`/`turns` → `agents`). The hand-written SQL the old chain carried outside the drizzle schema is in 0002: the task and schedule number sequences, four checks on `messages` and `inbox_items`, the `messages (task_id, comment_id)` foreign key and two partial indexes. Later changes are normal incremental migrations. The acceptance check (old chain 0000–0071 versus the baseline, compared by schema-only dump) is recorded in PR 4's body.
3. **Q75: The HKDF salt becomes brand-free:** `keys/v1` (replaces §4.2's kept salt). Nothing on disk depends on the old one: secrets, credentials, sessions and push subscriptions are in the empty database, and the VAPID keys are derived on demand.
4. **Q76: Owner swap `orlevii` → `usebrownie`.** The repo is `usebrownie/brownie`. That covers image paths, GitHub links, the docs site's social link and editLink, and the hero image. §8 step 15 (the later owner swap) is done here. The one remaining `orlevii` outside `docs/superpowers` is Or's personal GitHub profile in `apps/docs/src/authors.mjs`, which names a person, not the repo owner.
5. **Q77: No cutover guide** (replaces §8 and Q5). PR 4's body carries a short Deploying note:
   - a fresh start on an empty database;
   - the env renames;
   - the image paths;
   - the compose project and volume;
   - Pages: `runbrownie.com`, with Enforce HTTPS.

   Done-means 6 no longer applies.
6. **Q78: The envelope tag stays `<brownie-message`.** No change.
7. **Q79: The license changes from MIT to Apache 2.0.** `LICENSE` is the unmodified Apache License 2.0 text, with a `NOTICE` file. README, CONTRIBUTING, the base image label and the docs copy name Apache 2.0, and the two comparison pages are changed only in their license facts.
8. **Q80: Dark mode is neutral.** Dark mode goes back to main's greys (hue 250–255, chroma ≤0.009, ground `#15171A`), with Caramel as the thread between the modes: the signal, the signal text, the ring, the eyes, `--chart-1` and the logo hood. Warning, `--chart-4` and `--destructive-solid` keep their PR 4 values, and so does increased contrast in dark. The offline page's dark block, theme-color and the manifest use `#15171A`. The docs dark uses the same neutral greys with Caramel, plus a neutral band with a 1px gray-5 bottom rule. The designer regenerated the token table and DESIGN.md ("Night" becomes "Dark ground"). This replaces §7.1's Night ground for dark; light is unchanged.

