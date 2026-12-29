# T-20 Workspaces: the shell on releases, and the compatibility job (PR5) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every GitHub Release carries `brownie-shell-<version>.tar.gz` for self-hosting the Brownie app, and CI checks main's shell contract tests against the latest release's server, skipping with a visible notice while no release exists.

**Architecture:**
- **Tarball.** A `shell` job in `.github/workflows/release.yml` builds `apps/shell` at the release commit and packs `dist/` (which already contains `_headers` from PR3a) plus `apps/shell/HOSTING.md` as `README.md`. On a real release, the `release` job attaches it. On a pull request's dry run, it builds and packs without publishing, as the rest of the dry run does.
- **Compatibility job.** A `shell-compat` job in `.github/workflows/ci.yml` resolves the latest release tag, builds that tag from source (Brownie has no server image), runs its server against a Postgres service, and runs main's `shell-contract` vitest project against it, using PR3d's `CONTRACT_SERVER_URL`/`CONTRACT_CLIENT_ORIGIN` mode.
- Branch `ci/shell-release`, from the tip of PR4b's branch. About 300 changed lines.

**Tech Stack:** GitHub Actions, pnpm, Node 24, Postgres 18 service, `gh`.

**Spec:** `docs/superpowers/specs/2026-12-16-workspaces-design.md` §10.1–10.3. Decisions: issue #435 (D5, D22).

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

- **Pin actions as the workflow file already does.** `release.yml` pins by commit SHA with a version comment. `ci.yml` uses tags (`actions/checkout@v7`, `pnpm/action-setup@v6`, `actions/setup-node@v7` with `node-version: 24`, `cache: pnpm`). Follow each file's own style.
- **Dry runs publish nothing.** On `pull_request`, the `shell` job builds and packs and uploads nothing anywhere (no release, no artifact needed). Only `workflow_dispatch` on main attaches the file to the release.
- **"A failed release is resumed with Re-run failed jobs"** (the file's header): the `shell` job must be idempotent. It only builds and uploads a workflow artifact; the `release` job is the only one touching the Release.
- **No secrets** beyond the existing `github.token`. The compat server gets a throwaway `BROWNIE_SECRET_KEY` from `openssl rand -hex 32`, never printed.
- **Local verification:** run the shell build and the contract project only (`pnpm --filter @brownie/shell build`; `DATABASE_URL=postgres://postgres:postgres@127.0.0.1:<PGPORT>/postgres pnpm vitest run --project shell-contract`). Workflow syntax: `actionlint` if available, else `gh workflow view` after push. CI is the gate.

## Review Focus

1. **The latest release predates shell contract v1** (the first release cut before this stack lands). Discovery returns 404, and the job must fail clearly with "the latest release <tag> has no shell contract", not as a mysterious test failure. This holds until a release containing PR1 exists. Decide with the TL whether to skip instead: **default skip with a notice when `GET /api/shell` is 404** (a server too old for any shell is the "Update this server" case, not a regression).
2. **The release server needs config the CI doesn't provide** (`BROWNIE_HOME`, `PUBLIC_URL`, the agent port, Docker absent). It must boot to `/api/status` 200 within 60 s, or the job fails with the server log tail.
3. **A tag whose lockfile differs from main's:** install inside the tag's checkout with its own `--frozen-lockfile`, never main's `node_modules`.
4. **The tarball's README drifts from the real headers:** the README must point at `_headers` in the same tarball as the authoritative list and not repeat the values.
5. **A dry run on a PR that doesn't touch the shell** still builds the shell. That's acceptable (minutes), but the job must not need any write permission.

---

### Task 1: The hosting README

**Files:** Create `apps/shell/HOSTING.md`.

The content, in this order:
1. What it is: the Brownie app, static files, served from its own https origin.
2. "Headers": every response needs the headers in `_headers` (Cloudflare Pages and Netlify read that file as is). For nginx or Caddy, translate each line, with one worked nginx `add_header … always;` example for the CSP line and for `Cache-Control: no-store` on `/`, `/index.html`, `/sw.js`, `/manifest.webmanifest`, `/theme-boot.js`.
3. "SPA fallback": unknown paths (`/w/...`, `/add`) serve `index.html` with status 200.
4. "Allow your app on your servers": `BROWNIE_CLIENT_ORIGINS=https://<your app origin>` on each server (and keep `https://web.runbrownie.com` in the list if people also use the hosted app).
5. "https only".

- [ ] **Step 1: Write it.** No hostnames other than web.runbrownie.com and `example.com` placeholders.
- [ ] **Step 2: Commit** `docs(shell): how to host the Brownie app yourself`.

### Task 2: The shell job and the release asset

**Files:** Modify `.github/workflows/release.yml`.

- The `pull_request` paths stay as they are: this PR changes `release.yml`, so its own dry run runs.
- Add job `shell` (name `build (shell)`):
  - `needs: [plan]`, `runs-on: ubuntu-24.04`, `permissions: contents: read`;
  - checkout at the same ref the plan used, set up pnpm and Node 24, then `pnpm install --frozen-lockfile` and `pnpm --filter @brownie/shell build`;
  - pack: `cp apps/shell/HOSTING.md apps/shell/dist/README.md && tar -czf "brownie-shell-${VERSION}.tar.gz" -C apps/shell/dist .`, with `VERSION` = the plan job's version output, read the way the other jobs read it;
  - on `workflow_dispatch` only: `actions/upload-artifact` (SHA-pinned, as the file does) with name `shell`.
- `release` job: add `shell` to `needs`, add `needs.shell.result == 'success'` to its `if`, add a step `actions/download-artifact` (name `shell`), and change the create command to `gh release create "$TAG" --repo "$GITHUB_REPOSITORY" --verify-tag --generate-notes "brownie-shell-${TAG#v}.tar.gz"`.
- The `shell` job must build the **tagged** commit on a real release. Make it `needs: [plan, tag]` with the same `if` pattern the image builds use (`workflow_dispatch` → after `tag`, checking out the tag). On a PR, a separate `shell-dry` job with `needs: [plan]` builds and packs only. Mirror the existing `base-build`/`base-build-dry` pair exactly.

- [ ] **Step 1: Edit** the workflow as above.
- [ ] **Step 2: Verify locally:** `pnpm --filter @brownie/shell build`, then the same `tar` command into `/tmp/<you>/`; `tar -tzf` lists `index.html`, `_headers`, `README.md`, `sw.js`, `assets/…`.
- [ ] **Step 3: Push** and open the PR (draft). The dry run's `build (shell, dry run)` job is green. Paste its job URL in the PR.
- [ ] **Step 4: Commit** `ci(release): the Brownie app tarball on every release`.

### Task 3: The compatibility job

**Files:** Modify `.github/workflows/ci.yml` (a new job `shell-compat`). Create `scripts/shell-compat.sh`.

`scripts/shell-compat.sh` (bash, `set -euo pipefail`; CI-only, never run against the live ports):
1. `tag=$(gh release view --repo "$GITHUB_REPOSITORY" --json tagName -q .tagName 2>/dev/null || true)`. If empty: `echo "::notice title=Shell compatibility::No release yet: skipped. This job turns itself on with the first release."` and exit 0.
2. `git fetch --depth 1 origin "refs/tags/$tag:refs/tags/$tag"`, then `git worktree add "$RUNNER_TEMP/release" "$tag"`.
3. In `$RUNNER_TEMP/release`: `pnpm install --frozen-lockfile` and `pnpm build`.
4. Start the server: `node apps/server/dist/index.js` from that directory, in the background, writing its pid to `$RUNNER_TEMP/server.pid` and its log to `$RUNNER_TEMP/server.log`. Env:
   - `DATABASE_URL` (the service), `PORT=3100`, `BROWNIE_AGENT_PORT=3101`;
   - `PUBLIC_URL=http://localhost:3100`;
   - `BROWNIE_HOME=$RUNNER_TEMP/home`;
   - `BROWNIE_SECRET_KEY=$(openssl rand -hex 32)`;
   - `BROWNIE_CLIENT_ORIGINS=http://localhost:5999`;
   - `NODE_ENV=development` (so `http://localhost` client origins are accepted, spec §4.1).
5. Wait up to 60 s for `GET http://localhost:3100/api/status` = 200. On timeout, print `tail -n 50 server.log` and fail.
6. If `GET /api/shell` is 404: `echo "::notice title=Shell compatibility::$tag predates shell contract v1: skipped."` and exit 0 (Review Focus 1).
7. Back in the main checkout: `CONTRACT_SERVER_URL=http://localhost:3100 CONTRACT_CLIENT_ORIGIN=http://localhost:5999 pnpm vitest run --project shell-contract`.
8. `trap` on exit: `kill "$(cat "$RUNNER_TEMP/server.pid")"` (the pid file only).

`ci.yml` job `shell-compat`:
- `runs-on: ubuntu-latest`, `timeout-minutes: 25`, with the same `postgres:18` service block and `DATABASE_URL` as the `test` job;
- steps: checkout with `fetch-depth: 0`, pnpm, Node 24 with the pnpm cache, `pnpm install --frozen-lockfile`, then `scripts/shell-compat.sh` with `GH_TOKEN: ${{ github.token }}`;
- `permissions: contents: read`.

- [ ] **Step 1: Write the script and the job.**
- [ ] **Step 2: Verify the skip path locally** with a fake: `GITHUB_REPOSITORY=usebrownie/brownie GH_TOKEN=… scripts/shell-compat.sh`. No release exists today, so it prints the notice and exits 0. Run it from your worktree. It must not start anything.
- [ ] **Step 3: Verify the run path locally** against your own port. Temporarily point the script's tag at your branch's commit via `SHELL_COMPAT_REF=<sha>` (an override the script reads before step 1, for testing only, documented in its header). Use your own `<PGPORT>` in `DATABASE_URL` and override the ports with `SHELL_COMPAT_PORT=<PORT>`. The contract tests pass. Stop the server by its pid file.
- [ ] **Step 4: Push.** In CI the job shows the skip notice (no release yet). Paste the job URL in the PR.
- [ ] **Step 5: Commit** `ci: check the shell contract against the latest release`.

## Deferred from PR5

- **No real release has run the `shell` job or `release` wiring** (only the pull request dry run, by rule): the first real release is its first real test.
- **The `shell-compat` run path has only run locally against a branch commit** (`SHELL_COMPAT_REF`); until a release containing the shell contract exists, CI shows the skip notice.
- **The Safari pass is manual** (releases.md): it stays until Playwright's WebKit can run with a service worker.
