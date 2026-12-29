# T-20 Workspaces: deploy the Brownie app to Cloudflare Pages (PR6) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When the shell changes on main, CI builds `apps/shell` and deploys it to the Cloudflare Pages project serving web.runbrownie.com, with the headers from `_headers`.

**Architecture:**
- One new workflow, `.github/workflows/shell-deploy.yml`, triggered on `push` to `main` with `paths: [apps/shell/**, packages/shared/src/shell-contract.ts, packages/shared/src/push-worker/**, packages/shared/build/sw-plugin.ts, apps/web/src/tokens.css, apps/web/src/components/ui/**]` (everything the shell build includes), plus `workflow_dispatch`.
- It builds the shell (`dist/_headers` comes from PR3a) and deploys with `wrangler pages deploy apps/shell/dist --project-name "$PAGES_PROJECT" --branch main`.
- Or creates the Pages project and the DNS, and adds the secret `CLOUDFLARE_API_TOKEN` and the variables `CLOUDFLARE_ACCOUNT_ID` and `PAGES_PROJECT` (repository variables, not secrets, since neither is sensitive). Without them the job stops with a notice, not a failure, so the PR is green before Or acts.
- Branch `ci/shell-pages`, from the tip of PR5's branch. About 80 changed lines. The smallest PR in the stack, so Or's one manual step sits on a PR he can read in a minute (decision D15).

**Tech Stack:** GitHub Actions, `wrangler` via `npx --yes wrangler@<pinned version>` (pinned, no new repo dependency), pnpm, Node 24.

**Spec:** `docs/superpowers/specs/2026-12-16-workspaces-design.md` §10.4, §8.7. Decisions: issue #435 (D5, D15).

## Hard rules

1. Commits are authored and committed by Or Levi, with no Co-Authored-By trailer: `env -u GIT_AUTHOR_NAME -u GIT_AUTHOR_EMAIL -u GIT_COMMITTER_NAME -u GIT_COMMITTER_EMAIL git commit …`. After any rebase, re-check author and committer on every commit.
2. Never merge, never force-push, never use git stash (the stash is shared across every worktree).
3. Never run the full test suite locally (the host has 2 vCPUs, CI is the gate). Run the changed files' tests, scoped typecheck and lint. Don't use `vitest related` on shared modules.
4. Test databases and servers use your own Postgres port (5433+) and your own PORT/home dir. Never use :5432, :3000 or :3001, which are live. Pin DATABASE_URL on every test command, because the main checkout's .env points at the live database.
5. The machine is shared with the live factory. Stop processes only by your own pid file or port, never pkill/killall by pattern. Scratch files only in your own /tmp/<name> directory, never in the worktree. Delete only there, with absolute paths, never after a cd in the same command.
6. If a command is denied, stop and report the command and the reason to me. Don't make the same change by another route until I reply. Exception: "Classifier unavailable" means retry after a short wait.
7. Never print secrets or environment values (never dump env). Pipe raw Docker exec streams through tr -d '\000'.
8. On GitHub use plain names only: no factory mentions, every @handle in backticks. No secrets or deployment hostnames other than the public web.runbrownie.com.
9. Keep the repo binary-clean: no images or binaries committed. Screenshots go to /tmp, then onto the PR with `gh pr comment <n> --attach './x.png#alt'`.
10. Product questions go to the CPO, design questions to the designer (via the CPO here), technical questions to you.
11. No backward compatibility and no migrations concerns (pre-release), EXCEPT the shell contract, which is versioned and kept compatible.
12. Anything public (DNS, Cloudflare Pages, deploys, real credentials) only through me (I go to Or).
13. Root commands in agent containers use absolute paths and the fixed system PATH, never the agent's PATH (#362): say so in any brief touching containers/Dockerfile/entrypoint.

("me" in these rules = the tech lead.)

## Global Constraints

- **Nothing is deployed by the dev.** No `wrangler` command is ever run locally or with a real token. The first deploy happens in CI after Or merges and adds the secret.
- **The only hostname** named anywhere is web.runbrownie.com. The Pages project name is a variable, not hard-coded.
- **The cache lesson (T-19):** `_headers` already sends `no-store` for `index.html`, `sw.js`, the manifest and `theme-boot.js`, and `immutable` only for `/assets/*`. The deploy must not add a CDN rule that overrides them (Pages honours `_headers`).
- **SPA fallback:** Pages serves `index.html` for unknown paths only when there's no `404.html`. The build must not emit a `404.html`.
- **Concurrency:** `group: shell-deploy`, `cancel-in-progress: false` (deploys queue, never overlap).
- **Permissions:** `contents: read` only.

## Review Focus

1. **A deploy with the secret missing** must end green with a notice ("Cloudflare Pages isn't set up yet: an admin adds CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID and PAGES_PROJECT"), so main never goes red before Or acts.
2. **A change in apps/web's UI components** changes the shell's build too (the alias). That path must be in the trigger, or the hosted app drifts from main.
3. **A deep link** `https://web.runbrownie.com/w/a.example/inbox` must load the app (SPA fallback), not a 404. Or verifies this after the first deploy; the PR lists it in the steps for Or.
4. **A failed deploy** leaves the previous deployment live (Pages is atomic). The job's failure is visible on main.
5. **The token must never appear in logs:** it's passed only as `CLOUDFLARE_API_TOKEN` env to `wrangler`, never echoed.

---

### Task 1: The deploy workflow

**Files:** Create `.github/workflows/shell-deploy.yml`.

Content:
- `name: Deploy the Brownie app`.
- `on: push: branches: [main]` with the paths above, plus `workflow_dispatch`.
- `permissions: contents: read`. Concurrency as above.
- Job `deploy`, `runs-on: ubuntu-latest`. Steps:
  1. `actions/checkout@v7`, `pnpm/action-setup@v6`, `actions/setup-node@v7` (`node-version: 24`, `cache: pnpm`), `pnpm install --frozen-lockfile`.
  2. A `configured` step: with `env: { TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}, ACCOUNT: ${{ vars.CLOUDFLARE_ACCOUNT_ID }}, PROJECT: ${{ vars.PAGES_PROJECT }} }`. If any is empty, emit the notice from Review Focus 1 and set `ok=false`; else `ok=true`. Test emptiness with `[ -n "$TOKEN" ]`, never printing it.
  3. `if: steps.configured.outputs.ok == 'true'`: `pnpm --filter @brownie/shell build`. Then check that `apps/shell/dist/_headers` exists and `apps/shell/dist/404.html` doesn't, else fail.
  4. `if: steps.configured.outputs.ok == 'true'`: `npx --yes wrangler@<pin the current 4.x version> pages deploy apps/shell/dist --project-name "$PAGES_PROJECT" --branch main --commit-hash "$GITHUB_SHA"`, with env `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` and `PAGES_PROJECT` from secrets and vars.

- [ ] **Step 1: Write the workflow.**
- [ ] **Step 2: Verify the build half locally:** `pnpm --filter @brownie/shell build`; `dist/_headers` exists and `dist/404.html` doesn't. Don't run wrangler.
- [ ] **Step 3: Lint the workflow** with `actionlint` if available, otherwise rely on GitHub's parse after push (the workflow appears in `gh workflow list` without an error).
- [ ] **Step 4: Commit** `ci: deploy the Brownie app to Cloudflare Pages`.
- [ ] **Step 5: The PR body** carries a short "For Or" section, in plain words:
  - Create a Cloudflare Pages project (direct upload) and point web.runbrownie.com at it.
  - Add the repository secret `CLOUDFLARE_API_TOKEN` (Pages edit permission only).
  - Add the variables `CLOUDFLARE_ACCOUNT_ID` and `PAGES_PROJECT`.
  - After merging, run the workflow once (Actions → Deploy the Brownie app → Run). Then open web.runbrownie.com/w/example.com/ and check that the app loads (it shows the add flow's states, not a 404).

## Deferred from PR6

- **Trigger paths:** derived from the build's module ids (`apps/shell`, `apps/web/src/{components,features,hooks,lib}`, the shared CSS, all of `packages/shared/src`) plus `brand/**` (icons), `apps/web/vite/pwa-icons.ts`, the root `package.json` (version), the lockfile and workspace file. The plan's narrower list missed most of these, so the trigger is `apps/web/src/**` and `packages/shared/**`.
- **Dry run:** a `pull_request` job on the same paths builds and runs `apps/shell/scripts/check-deploy-output.sh` (also run before a deploy), with no secrets, in its own concurrency group. A deploy from a ref other than main is skipped.
- **Not done here (Or, after merge):** the Pages project, DNS, the secret and variables, and the first run.
- **Wrangler:** pinned to 4.174.0; bump it by hand.
