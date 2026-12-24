# Antigravity PR 8: image and docs — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The base image ships agy 1.6.4 at `/usr/local/bin/agy`:
- pinned by hash and labelled;
- checked at boot and in CI;
- with auto-update off.

The docs explain Antigravity to people who self-host and use it.

**Architecture:** Follow the Codex block (`images/base/Dockerfile` §10, `codex-version`, `codex.sha256`, `check-binaries.sh`, the workflows) line for line, with Google's tarball layout `https://storage.googleapis.com/antigravity-public/antigravity-cli/<build>/<platform>/…tar.gz`.

**Tech Stack:** Docker (BuildKit), bash, GitHub Actions, Astro Starlight docs.

**Spec:** `docs/superpowers/specs/2026-12-24-antigravity.md` §3 (env), §11 (docs), §12. Index: `docs/superpowers/plans/2026-12-24-antigravity.md`.

## Global Constraints

The index's Global Constraints apply in full. Branch `feat/agy-8-image-docs`, based on `feat/agy-7-ui`.

**The #362 rule** (every Dockerfile line and entrypoint this PR touches):
- root commands use absolute paths (`/usr/bin/curl`, `/usr/bin/sha256sum`, `/usr/bin/install`, `/bin/tar`) and the fixed system PATH, never the agent's PATH;
- agy is pinned by hash (`agy.sha256`, one line per arch);
- auto-update is off (`ENV AGY_CLI_DISABLE_AUTO_UPDATE=1` in the image, and per process from PR 4);
- follow the codex-version pattern.

**Other rules:**
- Find the 1.6.4 build id from Google's release listing (Paperclip's `antigravity-cli-distributions.json` layout). Never take it from the host agy's files.
- No binaries are committed (only version, build and hash text files).
- No live agy in CI. The image check runs `agy --version` only, which needs no account.

## Review Focus

1. **An arch with no line in `agy.sha256`** must fail the build with a clear message, never install an unverified binary. Test in Task 1 (a build with a stripped hash file).
2. **A tarball whose layout differs** (the binary isn't at the expected path inside it) must fail the build, not install nothing silently. Test in Task 1.
3. **An image built without `AGY_VERSION` / `AGY_BUILD` build args** must fail with Codex's style of message. Test in Task 1.
4. **The installed agy running as the agent user** must not try to self-update (`AGY_CLI_DISABLE_AUTO_UPDATE=1`): `agy --version` doesn't write under `$HOME`. Test in Task 1's smoke.
5. **`check-binaries.sh` with an agy whose `--version` prints extra words** must compare only the version token. Test in Task 1.

---

### Task 1: agy in the base image

**Files:**
- Create:
  - `images/base/agy-version` (`1.6.4`);
  - `images/base/agy-build` (Google's build id for 1.6.4: `agy --version` prints the version, and the URL needs the build);
  - `images/base/agy.sha256` (`<sha256> linux-x64` and `<sha256> linux-arm64`, computed from Google's tarballs you download in your own `/tmp`).
- Modify: `images/base/Dockerfile`: a new §10a after Codex, modelled on lines 211-242.
  - `ARG AGY_VERSION` and `ARG AGY_BUILD`, both validated (`^[0-9]+\.[0-9]+\.[0-9]+$` and `^[0-9]+$`).
  - `uname -m` → `linux-x64` / `linux-arm64`.
  - Download with `/usr/bin/curl -fsSL`, check the hash with `/usr/bin/awk` + `/usr/bin/sha256sum -c`, `/bin/tar -xzf`, then `/usr/bin/install -m 0755 <path in tarball> /usr/local/bin/agy`. Check the in-tarball path with `test -x` first.
  - `ENV AGY_CLI_DISABLE_AUTO_UPDATE=1`.
  - The label `io.brownie.agy.version="${AGY_VERSION}"` beside the Codex label (line 296).
- Modify: `images/base/check-binaries.sh`: `want_agy` from `agy-version`, and `check agy "$want_agy"`. Compare the first `x.y.z` token of `agy --version`.
- Modify: `.github/workflows/ci.yml:133,212` (`--build-arg AGY_VERSION=… --build-arg AGY_BUILD=…`), `base-image-build.yml` (inputs and args beside `codex_version`), `base-image.yml:69` (the same pin validation for `agy-version` and `agy-build`), and `release.yml:109` (the pair `agy:agy-version`).
- Modify: `images/base/README.md`: the agy row beside Codex, with how to bump it (version, build, both hashes).
- Modify: `images/base/test/smoke.sh`: `agy --version` as the agent user prints `1.6.4`, and `$HOME` holds no new agy files afterwards.
- Test: the image build plus `images/base/test/smoke.sh`

- [ ] **Step 1: Write the failing smoke checks** in `smoke.sh`:
  - `agy --version` contains the pin;
  - `/usr/local/bin/agy` is mode 0755 and owned by root;
  - `AGY_CLI_DISABLE_AUTO_UPDATE` is `1` in the image env;
  - no new files under the agent's `$HOME` after `agy --version` (Review Focus 4).
- [ ] **Step 2: Build and run the smoke** with the repo's documented local build command (the `ci.yml:133` form with your build args). Expected: FAIL (agy missing).
- [ ] **Step 3: Implement** the files above.
- [ ] **Step 4: Rebuild and run the smoke** and `check-binaries.sh`. Expected: PASS. Then the negative builds, each expected to FAIL with its message:
  - `agy.sha256` without the host's arch line (Review Focus 1);
  - `AGY_BUILD` pointing at a wrong path, so `test -x` fails (Review Focus 2);
  - no `AGY_VERSION` (Review Focus 3);
  - for Review Focus 5, a stub `agy` printing `agy version 1.6.4 (build x)` must pass `check-binaries.sh`'s comparison (run the function on its own).
- [ ] **Step 5: Commit** `feat(image): agy 1.6.4 pinned by hash in the base image`.

### Task 2: Docs

**Files:**
- Create: `apps/docs/src/content/docs/self-hosting/antigravity.md`, beside `codex.md`, in the same structure. It covers:
  - signing in with Google and the consent rule (the M3 copy as decided);
  - Gemini API keys from Google AI Studio;
  - deny rules (actions, how targets match, `~/` expansion, the built-in `agy login`/`logout` rules, "a guard against mistakes, not a security boundary");
  - what Waiting and subagent cards show, and that Antigravity doesn't report what subagents write;
  - the refused repo customizations (the §3.1 list and its copy);
  - Stop and "Stop all background work";
  - the undocumented env vars it relies on (`AGY_CLI_FORCE_FILE_TOKEN_STORAGE`, `AGY_ACP_FORCE_FILE_STORAGE`), which are tied to the pin and re-checked on every bump;
  - `BROWNIE_AGY_BIN` / `BROWNIE_DOCKER_AGY_BIN`.
- Modify: the docs sidebar config in `apps/docs/astro.config.mjs` (beside Codex), and the env var reference page that lists `BROWNIE_CODEX_BIN`.
- No "Preview" or beta wording anywhere (Or, 2026-12-24).
- Test: `pnpm --filter docs build` (or the docs package's build script name in `apps/docs/package.json`)

- [ ] **Step 1: Write the page** and the sidebar and env entries.
- [ ] **Step 2: Run** the docs build. Expected: it builds with no broken-link warnings for the new page.
- [ ] **Step 3: Check the copy:** grep the page for "Preview", "beta" and "Untested". Expected: no hits.
- [ ] **Step 4: Run** `pnpm biome check apps/docs`. Expected: PASS.
- [ ] **Step 5: Commit** `docs: Antigravity for self-hosters and users`. Open the PR against `feat/agy-7-ui`.
