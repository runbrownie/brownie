# Antigravity PR 5: Google sign-in — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A person signs in to Google for Antigravity from Brownie.
- `agy login --no-browser` runs in a PTY.
- The token file lands opaque in `/accounts/antigravity/<key>/.gemini/`, and each agent's gemini dir links to it.
- Verify and the start check catch a lost sign-in, and the lost-sign-in notice becomes per credential kind.

**Architecture:**
- `AgyLogin` (`apps/server/src/harnesses/antigravity/sign-in/login.ts`) drives the PTY on Claude's sign-in rails (`credentials/sign-in/host-pty.ts`: the Python PTY bridge on the host, `docker run -it` of the base image when Docker is ready).
- In both cases the login, `agy login --status` and the token read happen in one HOME before the PTY's home is deleted.
- `credential-service.fromGoogleSignIn` stores the row and the file. `syncAgyTokenLink` is Codex's `syncAccountLink` pattern.
- `SignInLost` gains a kind.

**Tech Stack:** TypeScript, Fastify, zod 4, drizzle, vitest; the Python PTY bridge (`PTY_BRIDGE`).

**Spec:** `docs/superpowers/specs/2026-12-24-antigravity.md` §6 (sign-in rows), §8, §16 M3, M6, M7, S2, S3. Index: `docs/superpowers/plans/2026-12-24-antigravity.md` ("Spec points" 4 and 5).


## Carry-overs from PR 1 (CTO, 2026-12-24)

- `createCredentialBodySchema` (PR 1) accepts `{harness: antigravity, kind: google, value}`. The create route must refuse `kind: google` with a value: it's sign-in only, like `chatgpt`. Test: POST /credentials with google plus a value returns 400.

## Global Constraints

The index's Global Constraints apply in full. Branch `feat/agy-5-google-sign-in`, based on `feat/agy-4-server-adapter`.
- **No live sign-in:** never run `agy login`, `agy logout` or `agy login --status` against the host agy. Every test uses a fake `agy` script (`packages/harness/testing/fake-agy-login.mjs`) that prints the F§7 prompt lines, reads a code, and writes a fake token file.
- The token bytes are never parsed, logged, put in an error or returned by an API. Only their presence and their file are handled.
- The email from `--status` is shown once in the success outcome and used for the key and the default name. It is stored nowhere else and never logged. Log the key only.
- Every DB test command carries your own `DATABASE_URL`.

## Review Focus

1. **The pasted value is a full callback URL with `code=` in it:** it must be written to the PTY as given and never logged. A `RunFailed` must carry no part of it. Test in Task 2.
2. **`--status` exits 0 but the token file isn't at `AGY_TOKEN_FILE`** (an agy bump renamed it) must fail with "Sign-in didn't complete. Try again.", never store a credential without a file. Test in Task 2.
3. **The same Google account added twice** (Add credential, not Sign in again) must give "This Google account is already added as {name}." and leave the first row and file as they were. Test in Task 3.
4. **agy's atomic rewrite replaced the agent's link with a plain file** (a refresh while running) must be put back as a link on the next start, logged `google.link_restored`, with the newer bytes kept in the account's file. Test in Task 4.
5. **Two people mid sign-in at once** must each get their own PTY and HOME, and one's code must never reach the other's PTY. Test in Task 2.

---

### Task 1: The login PTY

**Files:**
- Create: `apps/server/src/harnesses/antigravity/sign-in/pty.ts`: `startAgyLoginPty(d)`, the same shape as `startSetupTokenPty`, with:
  - host: `startHostPty({ bin, command: [bin, "login", "--no-browser"], extraEnv: AGY_LOGIN_ENV, parent })`. `bridgeEnv` gets an agy variant `agyBridgeEnv(serverEnv, dir)`: PATH and LANG from the allow-list, `TERM`, `HOME: dir`, `BROWSER: "true"`, the two FORCE_FILE vars and `AGY_CLI_DISABLE_AUTO_UPDATE=1`, and `GEMINI_API_KEY: ""`;
  - docker: `dockerAgyLoginArgs({ image, bin, serverId, name })`, a copy of `dockerSetupTokenArgs` with the same tmpfs HOME and env as the host, `--entrypoint=/bin/sh`, then `-c AGY_LOGIN_SCRIPT`. It drops `--rm`; the container is removed after the token is read.
- Create: `apps/server/src/harnesses/antigravity/sign-in/script.ts`: `AGY_LOGIN_SCRIPT(bin)`. It uses absolute paths only (#362) and runs:
  1. `<bin> login --no-browser`;
  2. on exit 0, prints the marker line `BWN-STATUS`, then runs `<bin> login --status` and prints `BWN-STATUS-EXIT <code>`;
  3. then `test -f "$HOME/.gemini/<AGY_TOKEN_FILE>"` prints `BWN-TOKEN yes|no`;
  4. then sleeps up to 60 s for the read.
- Create: `packages/harness/testing/fake-agy-login.mjs`. With `login --no-browser` it prints "Open this URL in a browser to sign in with Google:", then `https://accounts.example.com/o/oauth2/auth?x=1`, then a code prompt. It reads one line:
  - `good-code`, or a URL containing it → writes `$HOME/.gemini/<FAKE_AGY_TOKEN_FILE ?? AGY_TOKEN_FILE>` and exits 0;
  - anything else → "Invalid code" and exit 1.
  - `login --status` prints `Signed in as Person@Example.com (Google OAuth).` and exits 0 when that file exists, else exits 1.
- Test: `apps/server/src/harnesses/antigravity/sign-in/pty.test.ts`

- [ ] **Step 1: Write the failing tests** (host path, with the fake as `bin`):
  - `"the bridge runs agy login --no-browser with HOME = a fresh 0700 dir and no server env"`;
  - `"docker args: tmpfs HOME, no --rm, /bin/sh -c with absolute paths"` (assert every command word in `AGY_LOGIN_SCRIPT` starts with `/` or is a shell builtin);
  - `"the script prints BWN-STATUS-EXIT 0 and BWN-TOKEN yes after a good code"`.
- [ ] **Step 2: Run** `pnpm vitest run apps/server/src/harnesses/antigravity/sign-in/pty.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): agy login in a PTY on the host or in a throwaway container`.

### Task 2: `AgyLogin`, the attempt

**Files:**
- Create: `apps/server/src/harnesses/antigravity/sign-in/login.ts`: `class AgyLogin` and `parseAgyPrompt(buf: string): { url: string } | null` (the first `https://` line after "Open this URL in a browser to sign in with Google:", run through `stripTerminal`).
- Create: `packages/shared/src/agy-sign-in.ts`: the zod views, modelled on `codex-sign-in.ts`:
  - `agySignInStateSchema` = `idle | starting | waiting_code {url, expiresAt} | checking | done {credential, email} | failed {reason}`;
  - `reason` ∈ `expired | code_rejected | incomplete | duplicate | start_failed`.
- Test: `apps/server/src/harnesses/antigravity/sign-in/login.test.ts`

**Interfaces:**
- `new AgyLogin({ startPty, readToken, store, now, log, ttlMs = SIGN_IN_TTL_MS })`:
  - `startPty: () => Promise<PtyRun & { readToken(): Promise<Buffer | undefined> }>`;
  - `store: (r: { userId, accountKey, email, bytes, replace?: string }) => Promise<{ outcome: "added" | "updated"; credential: CredentialSummary } | { duplicate: string }>`.
- Methods:
  - `start(userId, opts: { replace?: string }): Promise<View>`, one attempt per user;
  - `submit(userId, code): Promise<View>`, which writes `code + "\n"` to that user's PTY;
  - `view(userId)`, `cancel(userId)`, `sweep()`.
- After `BWN-STATUS-EXIT 0`, the email is read from `Signed in as (.+) \(Google OAuth\)\.`:
  - `accountKey = sha256(email.trim().toLowerCase()).slice(0, 16)` (hex);
  - `BWN-TOKEN no` → `incomplete`;
  - else `readToken()` → `store`.
- The PTY is killed and the container removed on every end. The attempt expires at `ttlMs`, as Claude's.
- Failure copy (CPO), verbatim:
  - `expired` → "The sign-in expired. Start it again.";
  - `code_rejected` → "Paste the code or the address.";
  - `incomplete` → "Sign-in didn't complete. Try again.";
  - `duplicate` → "This Google account is already added as {name}.".

- [ ] **Step 1: Write the failing tests** (a fake `PtyRun` scripted from `fake-agy-login.mjs` output, plus one real host run with the fake bin):
  - `"start shows the URL from the line after the Google prompt"`;
  - `"a good code: checking, then done with the email and an added credential"`;
  - `"a full callback URL is written as given and never logged"` (Review Focus 1: a capturing `log` has no `code=`);
  - `"status 0 with no token file → incomplete, store not called"` (Review Focus 2: `FAKE_AGY_TOKEN_FILE=renamed`);
  - `"a wrong code → code_rejected"`;
  - `"past ttl → expired, PTY killed"`;
  - `"two users get two PTYs; a submit goes to its own"` (Review Focus 5);
  - `"the account key is sha256 of the lowercased email, 16 hex"`.
- [ ] **Step 2: Run** `pnpm vitest run apps/server/src/harnesses/antigravity/sign-in/login.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): the Google sign-in attempt for Antigravity`.

### Task 3: Storing the credential, the routes, and verify

**Files:**
- Modify: `apps/server/src/credentials/credential-service.ts`:
  - `fromGoogleSignIn(b: { userId; accountKey; email; bytes; replace?: string })`.
  - The ChatGPT-only queries at :123, :400, :415, :441 become kind-aware: `kind IN ('chatgpt','google')` where they mean "an account sign-in", or an explicit `google` arm.
  - Writes `bytes` to `agyAccountTokenFile(key)` (mode 0600, via the drive client, never logged), then inserts `{ harness: "antigravity", kind: "google", accountKey, name: name ?? email }`.
  - An existing `google` row with the key and no `replace` → `{ duplicate: row.name }`, and the file isn't touched.
  - With `replace` (Sign in again): the file is replaced, the row kept, and its lost state cleared.
- Create: `apps/server/src/routes/agy-sign-in.ts`: `POST /api/credentials/agy-sign-in` (start, body `{ replace?: string }`), `POST …/code` (`{ code: string ≤ 2048 }`), `GET …` (view), `DELETE …` (cancel). Session auth, as `routes/codex-sign-in.ts`.
- Modify: `apps/server/src/app.ts`: decorate `agySignIn` beside `codexSignIn`, and register the routes.
- Create: `apps/server/src/harnesses/antigravity/sign-in/status.ts`: `agyStatusCheck(o): (accountKey) => Promise<"ok" | "lost">`. It runs `<bin> login --status` in a throwaway (or a host tmp HOME), with the account's token file copied in, opaque, as `refresh-run.ts` does with `auth.json`. Exit 0 → ok.
  - **Write back (proxy review):** if `--status` refreshes the token in the throwaway, an agy that rotates refresh tokens would leave the account's file stale. So after the run, compare the throwaway's token bytes with the account file's, opaquely (byte equality, never parsed or logged). If they differ, write the newer bytes back to the account file, the way `credentials/chatgpt-refresh.ts`'s `writeBack` does for `auth.json` (same etag guard). Tests: unchanged bytes → no write; changed bytes → one write-back under the etag; an etag conflict → no overwrite, logged. If PR 3's smoke shows `--status` never rewrites the file, the write-back stays as a cheap guard, and a comment cites the smoke.
- Modify: `adapter.ts` `verifyCredential("google", accountKey)` → `agyStatusCheck` (S3).
- Test: `apps/server/src/credentials/credential-service.google.test.ts`, `apps/server/src/routes/agy-sign-in.test.ts`, `apps/server/src/harnesses/antigravity/sign-in/status.test.ts`

- [ ] **Step 1: Write the failing tests**:
  - `"a google sign-in stores the row (no value) and the token file under the account folder"`;
  - `"the name defaults to the email; the email is in no other column"`;
  - `"adding the same account again → duplicate with the first name; file unchanged"` (Review Focus 3);
  - `"sign in again replaces the file, keeps the row and clears lost"`;
  - routes: `"start, code, view, cancel round trip with the fake agy"`;
  - routes: `"another user can't see or submit to my attempt"`;
  - routes: `"the view never holds token bytes"`;
  - status: `"exit 0 → ok, exit 1 → lost"` (fake bin);
  - status: `"the copied token is removed after the check"`.
- [ ] **Step 2: Run** these three test files with your `DATABASE_URL`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them, plus the existing `credential-service` ChatGPT tests touched by the kind-aware queries (by file name). Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): Google sign-in credentials for Antigravity`.

### Task 4: The token link at start, and lost sign-in per kind

**Files:**
- Modify: `apps/server/src/harnesses/antigravity/credential.ts`:
  - `syncAgyTokenLink(drive, geminiDir, accountKey, log): Promise<AccountLink>`, Codex's `syncAccountLink` with `AGY_TOKEN_FILE`;
  - `checkAgyAccountFile(drive, accountKey)` (missing → the lost-sign-in error);
  - another credential kind removes a stale link.
- Modify: `workspace.ts`: call both for `google`.
- Modify: `apps/server/src/credentials/sign-in-lost.ts`: `raise(kind, accountKey, …)`, with the `:159` filter on the given kind. Callers in `app.ts` pass `"chatgpt"`; the Antigravity `lostSignIn` passes `"google"`.
- Modify: `packages/shared/src/messaging.ts:124`: `SIGN_IN_LOST_NOTICE` → `signInLostNotice(kind)` = `"<kind>_sign_in_lost"` (ChatGPT's id unchanged).
- Modify: the notice, Inbox and push copy. The Google texts (CPO, verbatim):
  - title "Google sign-in for {name} expired";
  - body "{N} agents can't run Antigravity until you sign in again." (1-agent form "1 agent can't run Antigravity until you sign in again.");
  - push "Google sign-in expired".
- Modify: `apps/server/src/drive/layout.ts`: `.agy-home*/antigravity-cli/antigravity-oauth-token-unified` is a credential file (M7), with Codex's `auth.json`.
- Test: `apps/server/src/harnesses/antigravity/credential.test.ts`, extend `apps/server/src/credentials/sign-in-lost.test.ts`, and the drive's credential-file test.

- [ ] **Step 1: Write the failing tests**:
  - `"a google start links the gemini dir's token file to the account's"`;
  - `"a replaced link (plain file) is restored, newer bytes kept, logged google.link_restored"` (Review Focus 4);
  - `"a missing account file fails the start as lost sign-in"`;
  - `"an api_key start removes a stale token link"`;
  - `"raise(google) marks only google rows of that key"`;
  - `"the google notice uses the CPO copy and id google_sign_in_lost"`;
  - `"chatgpt's notice id and copy are unchanged"`;
  - `"Files lists the token link as a credential file"`.
- [ ] **Step 2: Run** these with your `DATABASE_URL`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): Antigravity token links and per-kind lost sign-in`.

### Task 5 (separable, lands on Or's M3 answer): who can use a Google sign-in

**Files:**
- Modify: `apps/server/src/credentials/credential-service.ts`: the list for pickers, and the check at agent save and start. When `kind = 'google'`, only agents whose owner is `credentials.created_by` may use the credential.
- Test: extend `credential-service.google.test.ts`

- [ ] **Step 1: Write the failing tests**:
  - `"another user's picker list hides my google credential"`;
  - `"saving an agent of another user with my google credential is refused"`;
  - `"api keys stay shared"`.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement.** Keep it in its own commit so it can be dropped.
- [ ] **Step 4: Run** them, then `pnpm --filter @brownie/server exec tsc --noEmit`, `pnpm --filter @brownie/shared exec tsc --noEmit` and `pnpm biome check apps/server/src/harnesses/antigravity apps/server/src/credentials`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): a Google sign-in is its adder's own (M3)`. Open the PR against `feat/agy-4-server-adapter`. If Or hasn't answered M3, leave this commit out and say so in the PR body.
