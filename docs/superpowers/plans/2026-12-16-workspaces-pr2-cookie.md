# Workspaces PR2: the session inside the frame — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Decided by the frame check (2026-12-16, spec §4.6): signed links.** The partitioned cookie was rejected (WebKit drops it; Chromium doesn't send it on downloads), and the Origin CSRF check fell away with it. One PR, branch `feat/workspaces-signed-links`, stacked on `feat/workspaces-embedded`. Estimate ~1,300 changed lines.

**Goal:** The server's own UI works inside the shell's cross-site frame (images, downloads, uploads, both WebSockets, the API) in Chromium and WebKit, with no new way across a security boundary.

**Architecture:** Inside the frame the UI is same-origin with its server. Only the session cookie fails, because it's third-party there. This PR stops relying on the cookie there: a bearer token for fetches, and short HMAC-signed links for everything the browser loads by URL.

**Tech Stack:** Fastify 5, better-auth 1.7 (`bearer`), Node `crypto` (HKDF, HMAC), React 19, vitest.

**Spec:** `docs/superpowers/specs/2026-12-16-workspaces-design.md` §4.6, §5.4 (`token`), §7.3, §11 (T7). T-19's findings: `git show origin/spike/client-app:docs/spikes/2026-12-15-client-app.md` (Q2, Q3); its prototype `auth/signed-link.ts` is on that branch (`git show origin/spike/client-app:apps/server/src/auth/signed-link.ts`), to read, not to copy blindly.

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

("me" in those rules = the tech lead.)

## Commands

```bash
export DB="postgres://postgres:postgres@127.0.0.1:<PGPORT>/postgres"   # your own container, <PGPORT> 5523+
```

- Tests: `DATABASE_URL=$DB pnpm vitest run <files…>`
- Typecheck: `pnpm --filter @brownie/server exec tsc --noEmit` / `@brownie/web` / `@brownie/shared`
- Lint: `pnpm biome check <files…>`
- Local server for the browser checks: `PORT=<PORT> BROWNIE_HOME=/tmp/<you>/home DATABASE_URL=$DB …` with the pid recorded in `/tmp/<you>/pids`.

## Global Constraints

- Mutating methods are everything except `GET`, `HEAD` and `OPTIONS`.
- Signed links: 60 s life by default, at most 300 s. HKDF-SHA256 subkey info `"signed-link"` from `BROWNIE_SECRET_KEY`. Parameters `exp` (unix seconds) and `sig` (base64url HMAC-SHA256). Batch mint at most 100 URLs.
- The `token` message (shell→frame) comes from `shell-contract.ts` (PR1a Task 2). Only the frame's `lib/embedded.ts` receives it.
- AGENTS.md: every boundary gets a crossing test.

## Review Focus

1. **A signed link reused after its session signs out:** refused even within its 60 s. Task B1.
2. **A signed link for `/raw?path=a` used for `/raw?path=b` or with an extra `&download=1`:** refused. Task B1.
3. **An image list longer than the batch cap** (a folder of 150 images): the hook splits into batches of 100, and every image loads. Task B3.

---

# Signed links

### Task B1: `auth/signed-link.ts` and the `getUser` fallback

**Files:**
- Create: `apps/server/src/auth/signed-link.ts`
- Modify: `apps/server/src/auth/require-user.ts` (`getUser` falls back to a signed link when better-auth finds no session)
- Test: `apps/server/src/auth/signed-link.test.ts`, `apps/server/src/auth/auth.test.ts`

**Interfaces:**
- Produces:
  - `signLink(secretKey: string, input: { userId: string; sessionId: string; path: string; upgrade: boolean; now: number; ttlS?: number }): string`. `path` is path+query; it returns the URL with `exp` and `sig` appended.
  - `verifyLink(secretKey: string, method: string, url: string, isUpgrade: boolean, now: number): { userId: string; sessionId: string } | null`.
  - The signed string is `v1\n<userId>\n<sessionId>\n<exp>\n<GET|UPGRADE>\n<pathname>\n<sorted query without sig and exp>`. The URL carries `uid` and `sid` (the user and session ids, not secrets) next to `exp` and `sig`.
- `getUser` fallback: on no session, verify the link (GET/HEAD, or an upgrade when called without `reply`). It loads the session row by `sid`; the session must exist, be unexpired and belong to `uid`. Then the same disabled and principal checks as today.

- [ ] **Step 1: Write the failing tests.**
  - unit:
    - "a link verifies for its own path until it expires"
    - "a link is refused one second after exp"
    - "a changed path is refused"
    - "an added query parameter is refused" (`&download=1`)
    - "a GET link can't open a WebSocket and the reverse"
    - "a ttl over 300 s is clamped to 300"
    - "a tampered sig is refused"
  - route, in `auth.test.ts`, using the agent avatar route:
    - "an <img>-style GET with a fresh link and no cookie is served"
    - "the same link after sign-out is refused" (401)
    - "a disabled user's link is refused"
    - "a link minted for user A's session doesn't work if sid is swapped to B's"
- [ ] **Step 2: Run** `DATABASE_URL=$DB pnpm vitest run apps/server/src/auth/signed-link.test.ts apps/server/src/auth/auth.test.ts` → FAIL.
- [ ] **Step 3: Implement.** HKDF via `crypto.hkdfSync("sha256", secretKey, "", "signed-link", 32)`, computed once. Compare signatures with `timingSafeEqual`.
- [ ] **Step 4: Pass. Commit** `feat(server): signed links`.

### Task B2: `POST /api/links`, log redaction, cache headers

**Files:**
- Create: `apps/server/src/routes/links.ts`: `POST /api/links` (session), body `{ urls: string[] (1..100), ttlS?: number }` → `{ links: string[], expiresAt: string }`. Each URL must be a same-origin path (`sameOriginPath`-style check: starts with `/api/`, not `//` or `/\`), else 400 `invalid_link`. WebSocket paths (`/api/ws`, `/api/agents/:ref/viewport`) are minted as upgrade links.
- Modify: `apps/server/src/app.ts` `loggerOptions`: a `serializers.req` that logs `url` with `sig=<redacted>` (keep the default fields).
- Modify: the served-file routes:
  - `apps/server/src/http/served-file.ts`: add `referrer-policy: no-referrer`
  - `apps/server/src/routes/agents.ts:240`: the avatar's `cache-control` becomes `private, max-age=60` instead of `immutable` (check the current header)
- Test: `apps/server/src/routes/links.test.ts`, `apps/server/src/logging.test.ts`

- [ ] **Step 1: Write the failing tests.**
  - "a batch of links is minted for the caller's session and each works once fetched"
  - "a link for another origin is refused" (`https://evil.example/x`, `//evil`)
  - "more than 100 urls is refused"
  - "minting needs a session"
  - logging: "a signed link's sig never reaches the log" (the capture pattern in `logging.test.ts`)
- [ ] **Step 2: Run, fail. Step 3: Implement. Step 4: Pass. Commit** `feat(server): mint signed links in batches`.

### Task B3: The web app: bearer in the frame, signed links everywhere

**Files:**
- Create: `apps/web/src/lib/auth-transport.ts`, the one place that knows the mode:
  - `authHeaders(): Record<string, string>`: `{ authorization: "Bearer …" }` when embedded with a stored token, else `{}`
  - `fetchCredentials(): RequestCredentials`: `"omit"` when embedded, else `"same-origin"`
  - the token lives **in memory** (set by the shell's `token` message at every boot, spec §7.1). It's mirrored to `localStorage` key `bwn-frame-token` only as a cache, with every access in `try/catch`: frame storage throws under the legacy third-party-cookie block (measured). The shell's registry is the source of truth.
  - `setFrameToken(t: string | null)`
- Modify: `packages/shared/src/api-fetch.ts`: an injectable config (`configureApiFetch({ headers: () => Record<string,string>, credentials: () => RequestCredentials })`) so apps/web supplies `auth-transport` (T-19 did this; read its branch's diff of this file).
- Modify: `apps/web/src/lib/auth-client.ts`: `createAuthClient({ basePath, fetchOptions: { auth: { type: "Bearer", token: () => frameTokenOrUndefined() }, credentials } })`. Check the option names in better-auth's client types.
- Modify: `apps/web/src/lib/embedded.ts`: on `token`, `setFrameToken(token)` and refetch the session. On sign-in when embedded, store the `set-auth-token` too (PR1b already sends it to the shell). On `signed-out`, `setFrameToken(null)`.
- Create: `apps/web/src/lib/signed-url.ts`:
  - `useSignedUrl(path: string | null): string | undefined`
  - `useSignedUrls(paths: string[]): Map<string, string>`, batched (≤100 per request) and cached per path until 10 s before `expiresAt`, minting on demand
  - `signedUrl(path): Promise<string>` for imperative uses (downloads, sockets)
  - It applies in every mode (one path).
- Modify, the sites (re-verified on `spec/workspaces`):
  - `apps/web/src/components/agent-avatar.tsx:238,257,277`: the avatar `src` via `useSignedUrl`
  - `apps/web/src/features/session/attachment-list.tsx:13,56,67,107`: chip image, open, download
  - `apps/web/src/features/files/root.tsx:13`: `rawUrl` becomes `rawPath` (unsigned). Every caller uses `useSignedUrl(root.rawPath(...))`, or `signedUrl()` on click for downloads: `image-file.tsx:22`, `open-file.tsx:26`, `read-only-text-file.tsx:43`, `editable-text-file.tsx:100`, `markdown-file.tsx:27`, plus `download-card.tsx` and `file-strip.tsx` if they reach `rawUrl` (re-grep `rawUrl`)
  - `apps/web/src/features/files/workspace-root.ts:23` and `apps/web/src/features/skills/skill-root.ts:26`: produce `rawPath`
  - `apps/web/src/lib/ws.ts:31`: `url` may be `() => Promise<string>`; the default mints `signedUrl("/api/ws")` per connect attempt
  - `apps/web/src/features/viewport/use-viewport-socket.ts:54,355`: the same, with `maxFps` inside the signed query
  - `apps/web/src/features/session/uploads.ts:183-184`: `withCredentials = false` and `setRequestHeader("authorization", …)` from `authHeaders()` (no header when not embedded, where the same-origin cookie still goes with `withCredentials=false`)
  - the profile avatar (`/api/profiles/:name/avatar.svg`, T-19's list): re-grep `avatar.svg` in apps/web. If nothing loads it by URL, no change; say so in the PR.
  - `apps/web/public/sw.js:40,180`: unchanged here (same-origin cookie in its own tab; the shell's worker is PR4)
- Test: `apps/web/src/lib/signed-url.test.ts`, `apps/web/src/lib/ws.test.ts`, `apps/web/src/features/session/attachment-list.test.tsx` (create, or extend), `apps/web/src/lib/auth-transport.test.ts`

- [ ] **Step 1: Write the failing tests.**
  - "fifty avatars cost one mint request"
  - "150 paths are minted in two batches and all resolve"
  - "a cached link is reused until 10 s before expiry, then re-minted" (fake timers)
  - "each socket connect attempt mints a fresh link" (ws.test: two attempts → two mints)
  - "an attachment image uses a signed URL": the `img` `src` has `sig=`
  - "embedded, API calls carry the bearer and omit credentials"; "in its own tab they don't"
  - "an upload in the frame sends the bearer and no credentials"
- [ ] **Step 2: Run** `DATABASE_URL=$DB pnpm vitest run apps/web/src/lib/signed-url.test.ts apps/web/src/lib/ws.test.ts apps/web/src/features/session/attachment-list.test.tsx apps/web/src/lib/auth-transport.test.ts` → FAIL.
- [ ] **Step 3: Implement**, site by site, committing per area (avatars, attachments, files, sockets, uploads). After each, run that area's existing tests (`apps/web/src/features/files/*.test.tsx`, `apps/web/src/features/session/*.test.tsx`, `apps/web/src/features/viewport/*.test.ts*`).
- [ ] **Step 4: Typecheck `@brownie/web` and `@brownie/shared`.**

### Task B4: Cross-site browser check, and the PR

- [ ] **Step 1: A cross-site setup.** You need two different **sites**, not just ports: use `localhost` for the server and `127.0.0.1` for the host page (different sites for cookie purposes). Run the server with `BROWNIE_CLIENT_ORIGINS=http://127.0.0.1:<HOSTPORT>` (allowed outside production) and the PR1b Task 14 host page.
- [ ] **Step 2:** In Chromium with third-party cookies blocked, and in WebKit: sign in inside the frame; avatar, attachment open/download, workspace image and download, skill raw file, upload, `/api/ws` and the viewport socket all work; a reload keeps the session (the shell hands the token again at boot). Note that WebKit evicts partitioned storage after 7 days without interaction: the shell's `token` message covers that (spec D7). Record a results table in the PR.
- [ ] **Step 3:** Screenshots to `/tmp/<you>/`, attached. Scoped typecheck and lint, push, open a draft PR with base `feat/workspaces-embedded`, titled `feat: signed links replace the cookie at browser-loaded URLs (T-20 PR2)`. Report to the tech lead with the line count.

## Self-review notes

- **Spec coverage:**
  - §4.6: link format (B1), batch (B2), logs/Referer/cache (B2), the 11 sites and the bearer in the frame (B3), browser check (B4)
  - §5.4 `token` handling: B3
  - T7: crossing tests in B1, B2
- **Out of scope here:** the shell's own workers' fetches (PR4); popup providers (none exist).

## Deferred from PR1b (for PR2 and later)

- Bearer transport lives in `apps/web/src/lib/auth-transport.ts` (`bearerFetch`, used by `auth-client.ts` and the web `lib/api-fetch.ts` seam). PR2 extends the same module: WebSocket links, the upload XHR, `credentials: "omit"` inside the frame (spec §4.6), and the localStorage mirror of the token (`readEmbedCandidate` already takes `Storage | null`).
- A frame signed in by cookie only (a same-site dev host in PR1) has no token to put in `signed-in` after its session check, so it posts nothing. It goes away once the frame is always on the bearer.
- Add a Biome `noRestrictedImports` rule so a web file can't import `apiFetch` from `@brownie/shared` and skip the bearer (use `@/lib/api-fetch`).
- Canvas output (`renderIcon` / `renderMaskable`) can't run in jsdom: the 256 px and 512 px PNGs were checked in a browser, and the crop math is unit-tested. Add a Playwright check if the repo gets browser tests.
- `postTokenToOpener(token, {shellOrigin, v} | null, discovery, opener)` has no caller yet; the first popup provider must call it with the popup URL's `embed` and `v`.
- Still open from PR1a's list: `contractRangeSchema` doesn't require `min <= version`; `envelopeOf` returns bare `object`.

