# T-20 Workspaces: the shell (PR3a–PR3d) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Brownie app (`apps/shell`): a static PWA that holds Brownie servers as workspaces, each framed in its own sandboxed cross-origin iframe, with the approved design's rail, switcher, add flow, states and keys; plus the one-time add code on the server and its invite step in apps/web.

**Architecture:**
- Four stacked PRs, each green on its own:
  - **PR3a** `feat/shell-core`: the app skeleton, the shared tokens and components, the headers and CSP, and the pure modules (host, frame URL, contract negotiation, store, discovery, add checks). It renders first run and Add a server, ending at "checks passed".
  - **PR3b** `feat/shell-frames`: the frame runtime (the message bus, frames and LRU, the token flow, route mirroring, trust bar, states). Adding, signing in and using one workspace works end to end.
  - **PR3c** `feat/shell-chrome`: the rail, phone drawer and header, menus, remove, sign out, reorder, app menu, ⌘1–9, unread polling, badge and title.
  - **PR3d** `feat/shell-add-code`: the server half (`/api/shell/codes`, `/api/shell/claim`), the invite step and menu item in apps/web, the shell's claim path, and the HTTP contract tests.
- **How the shell shares apps/web's UI (decision):** the shell imports apps/web's source files directly, through a Vite and TypeScript alias. In the shell, `@/*` resolves to `apps/web/src/*`, so web files keep resolving their own `@/lib/utils` and similar. The shell's own code uses `~/*` → `apps/shell/src/*`. A Biome override restricts the shell's `@/` imports to `@/components/ui/*`, `@/components/confirm-dialog`, `@/components/wordmark`, `@/components/brand-paths`, `@/components/form-field`, `@/components/field-note`, `@/lib/utils` and `@/tokens.css`. Not `AuthCard`: it reads this server's team identity, so the shell composes its own auth column from Wordmark, FormField, FieldNote and Button. Rejected: moving the UI into a `packages/ui`, which rewrites 289 importers in apps/web and collides with the in-flight rebrand PRs. Rejected: copying the components, which drift. The tokens move out of `apps/web/src/styles.css` into `apps/web/src/tokens.css`, which both apps import (spec §8.1).
- The contract types and schemas come only from `@brownie/shared`'s `shell-contract.ts` (PR1).

**Tech Stack:** React 19, Vite 8, TanStack Router, Tailwind 4, radix-ui, vaul, sonner (via apps/web's components), Zod 4, IndexedDB, Vitest (jsdom), `fake-indexeddb` (dev), Fastify, better-auth 1.7 `oneTimeToken`.

**Spec:** `docs/superpowers/specs/2026-12-16-workspaces-design.md` (§5, §6, §7.4, §8, §11). Design: `docs/designs/workspaces-shell.md` (the CPO rulings at its top win). Decisions: issue #435.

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

- **Branches:** PR3a branches from the tip of the PR2 branch (PR2b's, if CHIPS won). Each later PR3 branch comes from the one below it. Worktrees go under `/home/ubuntu/projects/open-factory/.worktrees/<ref>-<branch>`.
- **Commands:**
  - `<PGPORT>`: your Postgres (5523+). `<PORT>`: your server (3226+). `<SHELLPORT>`: your shell dev server (`<PORT>`+1000).
  - Shell unit tests: `pnpm vitest run --project shell <files>`.
  - Server tests: `DATABASE_URL=postgres://postgres:postgres@127.0.0.1:<PGPORT>/postgres pnpm vitest run --project node <files>`.
  - Typecheck: `pnpm --filter @brownie/shell exec tsc --noEmit` (and `--filter @brownie/server`/`@brownie/web` when touched).
  - Lint: `pnpm biome check apps/shell <other touched dirs>`.
- **The contract** is `SHELL_CONTRACT_VERSION = 1` from `@brownie/shared`. The shell never defines a message or response shape itself; it parses with the shared schemas.
- **Workspace record** (spec §8.2), exactly: `{ host, origin, name, iconUrl, order, muted, token: string | null, pushSubscriptionId: string | null, contract: { version, min }, lastPath, lastSeen }`.
- **The iframe attributes** are exactly spec §8.3. The sandbox is never removed. A break gets the narrowest added flag, or goes to the TL.
- **Live frames:** `LIVE_FRAMES_DESKTOP = 5`, `LIVE_FRAMES_PHONE = 3` (a coarse pointer or a viewport under 768px), in `apps/shell/src/lib/limits.ts`, with a comment citing the frame check: about 45 MB per extra live frame (Chromium PSS, idle Inbox), 588 MB for five (`docs/spikes/2026-12-16-workspaces-frame.md`).
- **Copy:** exactly design §11. Check 6 and the Not allowed state use "An admin can allow web.runbrownie.com in the server's configuration." (CPO ruling, spec §8.1). Strings live in `apps/shell/src/copy.ts`.
- **No `localStorage` for workspace data:** IndexedDB only. One exception: the theme preference key `bwn-shell-theme`, which the pre-paint script must read synchronously. It isn't sensitive.
- **Production CSP** (spec §8.7, plus A21): `style-src 'self' 'unsafe-inline'`. `script-src 'self'`, never with `unsafe-*`. No inline `<script>` in `index.html`.

## Review Focus

1. **A second workspace's message arrives while the first is current.** It must update only its own tile and never be attributed to the visible one. Test: the bus routes by `event.source` even when two frames share no origin with the event (PR3b, Task 7).
2. **A server that answers discovery but whose frame never loads, or loads its own error page.** The shell shows Unreachable after the load timeout, but never paints over a 5xx page the server rendered (design §6). Test in PR3b, Task 9.
3. **The add code in the URL fragment survives in history after the claim.** It must be removed from the address bar before the claim request is sent. Test in PR3d, Task 15.
4. **Hosts typed with odd forms** (uppercase, a trailing dot, `:443`, an IDN, a path, a trailing slash, `https://` with credentials) must canonicalize to one key, so check 8 ("already added") catches duplicates. Test in PR3a, Task 2.
5. **A Back press after switching workspaces** steps back to the previous workspace, not into a stale frame entry. Test: switching is the one `pushState` and `route` mirroring never pushes (PR3b, Task 8). Confirm in the browser e2e.

---

## PR3a: `feat/shell-core` (about 1,300 changed lines)

### Task 1: The app skeleton, shared tokens and components, headers

**Files:**
- Create: `apps/shell/package.json` (`@brownie/shell`, private, scripts `dev`, `build`; deps: `@brownie/shared`, `react`, `react-dom`, `@tanstack/react-router`, `zod`, and the same versions as apps/web of `radix-ui`, `vaul`, `sonner`, `lucide-react`, `class-variance-authority`, `tw-animate-css`, `shadcn`, and the three `@fontsource-variable` packages; devDeps as apps/web's test and build tools plus `fake-indexeddb`)
- Create: `apps/shell/vite.config.ts`, `apps/shell/tsconfig.json`, `apps/shell/index.html`, `apps/shell/public/theme-boot.js`, `apps/shell/public/manifest.webmanifest`, `apps/shell/src/main.tsx`, `apps/shell/src/styles.css`, `apps/shell/src/test-setup.ts`
- Create: `apps/shell/headers.ts` (`SHELL_HEADERS`, `devHeaders()`), `apps/shell/vite/headers-plugin.ts`
- Create: `apps/web/src/tokens.css`. Modify: `apps/web/src/styles.css` (move the `@theme inline` block and the `:root`/`[data-theme]` variable blocks into tokens.css; import it)
- Modify: `vitest.config.ts` (add the project `"apps/shell"`), `biome.json` (an override for `apps/shell/**`: `noRestrictedImports` allowing only the four `@/` paths in the Architecture section)
- Test: `apps/shell/headers.test.ts`

**Interfaces:**
- Produces: `SHELL_HEADERS: Record<string, string>` (the spec §8.7 headers, production), `devHeaders(): Record<string,string>` (the same CSP with `http://localhost:*` added to `frame-src` and `connect-src`, `script-src 'self' 'unsafe-inline'` for React Refresh's inline preamble, and no `require-trusted-types-for`), and `cspOf(headers): Map<string, string[]>` (directive → sources).
- Vite: `resolve.alias` `@` → `../web/src`, `~` → `./src`. Tailwind `@source "../../web/src/components/ui"` in `apps/shell/src/styles.css`. `build.modulePreload.polyfill = false`. The dev server runs on `<SHELLPORT>` and sends `devHeaders()`. The build emits `dist/_headers` (Cloudflare Pages format) from `SHELL_HEADERS`, with `Cache-Control: no-store` for `/`, `/index.html`, `/manifest.webmanifest`, `/sw.js`, `/theme-boot.js`, and `public, max-age=31536000, immutable` for `/assets/*`.
- `index.html` has no inline script. It loads `/theme-boot.js`, which sets `<html data-theme>` from `localStorage["bwn-shell-theme"]` (`system|light|dark`) and `prefers-color-scheme`.

- [ ] **Step 1: Write the failing tests** in `apps/shell/headers.test.ts`:
  - "production script-src never allows inline or eval": `cspOf(SHELL_HEADERS).get("script-src")` equals `["'self'"]` and contains neither `'unsafe-inline'` nor `'unsafe-eval'`. This catches the A21 style exception spreading to scripts.
  - "nobody may frame the shell": `frame-ancestors` is `["'none'"]`.
  - "Trusted Types are required in production": `require-trusted-types-for` is `["'script'"]`.
  - "dev headers allow only localhost beyond https": `cspOf(devHeaders()).get("frame-src")` equals `["https:", "http://localhost:*"]`.
- [ ] **Step 2: Run it:** `pnpm vitest run --project shell apps/shell/headers.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** the files above. The CSP string is built from a directive map, with a comment above `style-src`: "radix-ui (react-remove-scroll), vaul and sonner inject <style> at runtime; the boundary is script-src, which stays 'self' (decision D11/Q21)".
- [ ] **Step 4: Run the tests** again (PASS). Then `pnpm --filter @brownie/shell build`: `dist/_headers` exists and `dist/index.html` contains no `<script>` without `src`.
- [ ] **Step 4b: Build checks (proxy review).** Add `apps/shell/scripts/check-build.ts`, run after `vite build` in the shell's `build` script (so CI runs it). (1) It parses the built `dist/_headers` (generated only from `SHELL_HEADERS`, one source) and asserts the CSP's `script-src` is exactly `'self'`, `frame-ancestors 'none'` and `require-trusted-types-for 'script'`. (2) It reads Vite's build manifest (`build.manifest: true`) and fails if any bundled module id is under `apps/web/src/lib/api`, `apps/web/src/lib/auth-client`, `apps/web/src/router` or `apps/web/src/routes`. Biome checks only direct imports; this catches what they pull in transitively. Break it once (import `@/lib/api` in a scratch edit), see it fail, revert. Then `pnpm --filter @brownie/web build` succeeds, and the web app still looks the same (open the dev server once and compare a page: tokens moved, not changed).
- [ ] **Step 5: Lint and typecheck** (Global Constraints). The Biome override must fail on `import x from "@/lib/api"` in a scratch edit: try it, then revert.
- [ ] **Step 6: Commit** `feat(shell): the app skeleton with shared tokens and its CSP`.

### Task 2: Host canonicalization

**Files:** Create `apps/shell/src/lib/host.ts`. Test `apps/shell/src/lib/host.test.ts`.

**Interfaces:**
- Produces: `type HostResult = { ok: true; host: string; origin: string } | { ok: false; reason: "empty" | "invalid" | "not-https" | "local"; suggestion?: string }` and `canonicalHost(input: string, opts?: { dev?: boolean }): HostResult`.
- Accepted input: `host`, `host:port`, or an `https://` URL. Paths, query, hash and the trailing slash are dropped. Credentials are invalid. Lowercase. IDN becomes punycode (via `new URL`). `:443` is dropped. A trailing dot is dropped. `origin = "https://" + host`.
- `not-https`: an `http://` input, with `suggestion = "https://<host>"` (design check 3, "Use https://host").
- `local`: `localhost`, `*.localhost`, `*.local`, any IPv4 or IPv6 literal. With `opts.dev` (the app passes `import.meta.env.DEV`), `http://localhost:<port>` is ok, with `origin = "http://localhost:<port>"`.

- [ ] **Step 1: Write the failing test** with `test.each`:
  - `"Brownie.Example.com."`, `"https://brownie.example.com:443/inbox?x=1#y"` and `"brownie.example.com/"` all → `{ ok: true, host: "brownie.example.com", origin: "https://brownie.example.com" }`.
  - `"bücher.example"` → host `"xn--bcher-kva.example"`.
  - `"brownie.example.com:8443"` → host `"brownie.example.com:8443"`.
  - `""` and `"  "` → `empty`.
  - `"https://user:pw@x.example"`, `"not a host"` and `"https://"` → `invalid`.
  - `"http://x.example"` → `not-https` with `suggestion: "https://x.example"`.
  - `"localhost"`, `"10.0.0.2"`, `"[::1]"` and `"nas.local"` → `local`.
  - `"http://localhost:3226"` with `{dev:true}` → ok, origin `"http://localhost:3226"`; without dev → `not-https`.
- [ ] **Step 2: Run** `pnpm vitest run --project shell apps/shell/src/lib/host.test.ts`. FAIL.
- [ ] **Step 3: Implement** with `new URL(input.includes("://") ? input : "https://" + input)`, then the rules above.
- [ ] **Step 4: Run** again. PASS.
- [ ] **Step 5: Commit** `feat(shell): canonical workspace hosts`.

### Task 3: The frame URL and its inverse

**Files:** Create `apps/shell/src/lib/frame-url.ts`. Test `apps/shell/src/lib/frame-url.test.ts`.

**Interfaces:**
- Consumes: `SHELL_CONTRACT_VERSION` from `@brownie/shared`.
- Produces:
  - `frameUrl(origin: string, path: string, embed: { shellOrigin: string; v: number }): URL`. It throws `FrameUrlError` when `new URL(path, origin).origin !== origin`. It sets `embed=<shellOrigin>` and `v=<v>`.
  - `shellPath(host: string, url: URL | string): string` → `/w/<host><pathname><search without embed and v><hash>`.
  - `parseShellPath(pathname: string): { host: string; path: string } | null` (`/w/<host>` alone → path `/`).

- [ ] **Step 1: Write the failing tests:**
  - "a path cannot leave the server's origin": `test.each(["//evil.example/x", "https://evil.example/", "/\\evil.example", "\t//evil.example"])` throws `FrameUrlError`. This is the security crossing test for T10.
  - "builds the framed URL with embed and version": `frameUrl("https://a.example", "/inbox?tab=all#x", {shellOrigin:"https://web.runbrownie.com", v:1}).href === "https://a.example/inbox?tab=all&embed=https%3A%2F%2Fweb.runbrownie.com&v=1#x"`.
  - "the mirrored path strips embed and v": `shellPath("a.example", "https://a.example/inbox?tab=all&embed=https%3A%2F%2Fweb.runbrownie.com&v=1#x") === "/w/a.example/inbox?tab=all#x"`.
  - "parses deep links": `parseShellPath("/w/a.example:8443/tasks/T-1")` → `{ host: "a.example:8443", path: "/tasks/T-1" }`, and `parseShellPath("/add")` → `null`.
- [ ] **Step 2: Run.** FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** PASS.
- [ ] **Step 5: Commit** `feat(shell): one frame URL builder with an origin assertion`.

### Task 4: Contract negotiation and discovery

**Files:** Create `apps/shell/src/lib/contract.ts`, `apps/shell/src/lib/discovery.ts`. Test `apps/shell/src/lib/contract.test.ts`, `apps/shell/src/lib/discovery.test.ts`.

**Interfaces:**
- Consumes: `shellDiscoverySchema`, `SHELL_CONTRACT_VERSION` from `@brownie/shared` (PR1; the name may differ, so use PR1's export).
- Produces:
  - `negotiate(server: { version: number; min: number }, shell = SHELL_CONTRACT_VERSION): { kind: "ok"; v: number } | { kind: "too-old" } | { kind: "needs-newer-app" }`, per spec §5.1.
  - `type Discovery = z.infer<typeof shellDiscoverySchema>`.
  - `discover(origin: string, fetchImpl: typeof fetch = fetch): Promise<{ kind: "offline" } | { kind: "unreachable" } | { kind: "not-brownie" } | { kind: "ok"; info: Discovery }>`. It calls `GET <origin>/api/shell` with `credentials: "omit"` and a 10 s `AbortSignal.timeout`. `offline` when `navigator.onLine === false`. A network or timeout error → `unreachable`. A non-2xx response, non-JSON, or a schema failure → `not-brownie`. `info.origin !== origin` → `not-brownie`.

- [ ] **Step 1: Write the failing tests:**
  - negotiate: `{version:1,min:1}` → ok v1. `{version:2,min:1}` → ok v1. `{version:0,min:0}` → too-old. `{version:3,min:2}` → needs-newer-app (with shell 1).
  - discover, with a fake fetch: valid JSON → ok. `TypeError` → unreachable. 404 → not-brownie. `{}` → not-brownie. A body whose `origin` differs → not-brownie ("a server must not claim another's identity"). Offline → offline.
- [ ] **Step 2: Run.** FAIL. **Step 3: Implement.** **Step 4: Run.** PASS.
- [ ] **Step 5: Commit** `feat(shell): discovery and contract negotiation`.

### Task 5: The workspace store

**Files:** Create `apps/shell/src/lib/store.ts`. Test `apps/shell/src/lib/store.test.ts` (it imports `fake-indexeddb/auto`).

**Interfaces:**
- Produces: `type Workspace` (Global Constraints), `type AppSettings = { notifyDevice: boolean; stripDismissedAt: string | null; stripDismissals: number }`, and:
  - `openStore(): Promise<Store>`, with database `brownie-shell` version 1 and stores `workspaces` (keyPath `host`) and `app` (one record, key `"app"`).
  - `Store` methods: `list(): Promise<Workspace[]>` (sorted by `order`), `get(host)`, `put(w: Workspace)`, `remove(host)`, `nextOrder(): Promise<number>`, `app(): Promise<AppSettings>`, `setApp(patch: Partial<AppSettings>)`.
  - It's a small hand-written promise wrapper (no new runtime dependency).

- [ ] **Step 1: Write the failing tests:**
  - "workspaces come back in their order": put b (order 2) then a (order 1); `list()` → [a, b].
  - "remove deletes the token with the workspace": put with a token, remove, `get` → undefined.
  - "app settings default": `app()` on an empty database → `{ notifyDevice: false, stripDismissedAt: null, stripDismissals: 0 }`.
- [ ] **Step 2: Run.** FAIL. **Step 3: Implement.** **Step 4: Run.** PASS.
- [ ] **Step 5: Commit** `feat(shell): the workspace store`.

### Task 6: Add a server, first run, and the add checks

**Files:**
- Create: `apps/shell/src/lib/add-checks.ts`, `apps/shell/src/copy.ts`, `apps/shell/src/routes/__root.tsx`, `apps/shell/src/routes/index.tsx`, `apps/shell/src/routes/add.tsx`, `apps/shell/src/features/add/add-form.tsx`, `apps/shell/src/features/add/first-run.tsx`, `apps/shell/src/router.tsx`
- Test: `apps/shell/src/lib/add-checks.test.ts`, `apps/shell/src/features/add/add-form.test.tsx`

**Interfaces:**
- Consumes: `canonicalHost`, `discover`, `negotiate`, `Store`.
- Produces:
  - `type AddFailure = "empty" | "invalid" | "not-https" | "local" | "offline" | "unreachable" | "not-brownie" | "not-allowed" | "too-old" | "needs-newer-app" | "exists"`.
  - `runAddChecks(input: string, deps: { discover: typeof discover; store: Pick<Store, "get">; dev: boolean }): Promise<{ ok: true; host: string; origin: string; info: Discovery; v: number } | { ok: false; failure: AddFailure; host?: string; suggestion?: string; serverVersion?: string }>`. The order is the design's §4.2 (1, 2, 3, 3b, 4, 5, 6, 7, 7b, 8) and it stops at the first failure.
  - `<AddForm onAdded(result) />`: the design's field, note line, Continue/Checking… and the error blocks for checks 6, 7 and 7b with their actions. It validates on submit only. `/add?server=<host>` pre-fills the field and stops at Continue; nothing runs before the click.
  - Routes: `/` shows `<FirstRun>` when the store is empty, else redirects to `/w/<host of the lowest order>`. `/add`. The `/w/$host/$` route comes in PR3b.

- [ ] **Step 1: Write the failing tests:**
  - `add-checks.test.ts` with `test.each`: one row per failure, each with the fake discover result that causes it and the expected failure, plus the order test "an http address is refused before any network call" (discover not called).
  - `add-form.test.tsx`:
    - "a failed check shows its sentence on the note line and keeps the field" (unreachable → the text "Can't reach a.example. Check the address, and that the server is running.").
    - "not allowed offers Open host in its own tab" (a link with name "Open a.example", `target="_blank"`, `rel` containing `noopener`).
    - "Use https://host rewrites the field without submitting".
- [ ] **Step 2: Run.** FAIL. **Step 3: Implement.** Copy from design §11 goes in `copy.ts`, with the CPO's configuration wording for check 6. **Step 4: Run.** PASS.
- [ ] **Step 5: Manual check:** run `pnpm --filter @brownie/shell dev` on `<SHELLPORT>` and a local server on `<PORT>` with `BROWNIE_CLIENT_ORIGINS=http://localhost:<SHELLPORT>`. Adding `http://localhost:<PORT>` reaches "checks passed" (a placeholder until PR3b). Screenshot first run and an error state to /tmp and attach them to the PR.
- [ ] **Step 6: Commit** `feat(shell): first run and Add a server with ordered checks`.

---

## PR3b: `feat/shell-frames` (about 1,500 changed lines)

### Task 7: The message bus

**Files:** Create `apps/shell/src/frames/bus.ts`. Test `apps/shell/src/frames/bus.test.ts`.

**Interfaces:**
- Consumes: `frameToShellMessageSchema`, `shellToFrameMessage` types and `envelope` from `@brownie/shared` (PR1 names).
- Produces:
  - `createFrameBus(opts: { origin: string; v: number; window: () => Window | null; onMessage: (m: FrameToShellMessage) => void; now?: () => number }): FrameBus`.
  - `FrameBus`: `handle(e: MessageEvent): boolean` (true when it was this frame's) and `post(m: ShellToFrameMessage): void`. `post` calls `window()?.postMessage({ brownie: "shell", v, ...m }, origin)`, never `"*"`.
  - `routeMessage(e: MessageEvent, buses: Iterable<FrameBus>): void`: the one `window` `"message"` listener's body.
  - `handle` drops a message unless `e.origin === origin && e.source === window()` and the envelope parses with `v === opts.v`. Flood guard: at most 50 accepted messages per rolling second per bus; the rest are dropped.

- [ ] **Step 1: Write the failing tests** (crossing tests for T1, T3, T11):
  - "a message from the right origin but another window is dropped".
  - "a message from the right window but another origin is dropped".
  - "a message with another contract version is dropped".
  - "an unknown type is ignored without error".
  - "a valid unread message reaches only its own workspace": two buses, one event → only the matching `onMessage` called.
  - "a token is posted only to the frame's own origin": `post({type:"token", token:"t"})` → the fake window's `postMessage` called with `targetOrigin === "https://a.example"` (never `"*"`).
  - "more than 50 messages in a second are dropped" (fake `now`).
- [ ] **Step 2: Run.** FAIL. **Step 3: Implement.** **Step 4: Run.** PASS.
- [ ] **Step 5: Commit** `feat(shell): an origin- and source-checked message bus`.

### Task 8: Frames, the LRU, and route mirroring

**Files:**
- Create: `apps/shell/src/lib/limits.ts`, `apps/shell/src/lib/lru.ts`, `apps/shell/src/frames/workspace-frame.tsx`, `apps/shell/src/frames/frames-host.tsx`, `apps/shell/src/workspaces/provider.tsx`, `apps/shell/src/routes/w.$host.$.tsx`
- Test: `apps/shell/src/lib/lru.test.ts`, `apps/shell/src/frames/frames-host.test.tsx`

**Interfaces:**
- Produces:
  - `liveFrameCap(): number` (5 desktop, 3 phone, from `limits.ts`).
  - `touchLru(live: readonly string[], host: string, cap = liveFrameCap()): { live: string[]; evicted: string[] }` (most recent first).
  - `WorkspacesProvider` exposes `use(WorkspacesContext)` as `{ state: { workspaces: Workspace[]; current: string | null; live: string[]; status: Record<string, WorkspaceStatus>; unread: Record<string, number>; titles: Record<string, string> }, actions: { open(host, path?): void; add(result, token?): Promise<void>; remove(host): Promise<void>; signOut(host): Promise<void>; move(host, delta: -1 | 1): Promise<void>; setMuted(host, muted): Promise<void> }, meta: { shellOrigin: string } }` (composition pattern: state / actions / meta).
  - `type WorkspaceStatus = "loading" | "ready" | "pending-add" | "signed-out" | "unreachable" | "too-old" | "not-allowed" | "needs-newer-app"`.
  - `<WorkspaceFrame host origin v initialPath hidden />` renders exactly the spec §8.3 iframe (`title` = the workspace name). Its `src` is computed **once** at mount from `initialPath`, never from later URL changes.
  - `<FramesHost />` renders one `WorkspaceFrame` per `live` host. Inactive ones get the `hidden` attribute (they keep running).
  - **Mirroring:** on `route {path}` from the current workspace, the provider calls `router.navigate({ to: shellPath(...), replace: true })`. Opening another workspace is `navigate` without `replace` (the one push). The route component reads `$host` and the splat: a change of `$host` (Back across a switch) opens that workspace; a change of only the splat does nothing (the frame already moved). If TanStack re-renders the frame or adds history entries here, replace it with the hand router (about 30 lines on `history.replaceState`/`pushState` and `popstate`) and say why in the PR (decision D11).

- [ ] **Step 1: Write the failing tests:**
  - lru: touching a 6th host evicts the least recent. Touching an existing host moves it first and evicts nothing.
  - frames-host:
    - "a frame carries the sandbox without top navigation": the iframe's `sandbox` attribute's tokens equal the spec list exactly and include no `allow-top-navigation*` (crossing test for T2).
    - "mirroring a route replaces history instead of pushing": with a memory history, posting `route` three times leaves `history.length` unchanged, and the location is `/w/a.example/tasks`.
    - "switching workspaces pushes one entry".
    - "the frame's src does not change when its route is mirrored".
- [ ] **Step 2: Run.** FAIL. **Step 3: Implement.** **Step 4: Run.** PASS.
- [ ] **Step 5: Commit** `feat(shell): live frames with route mirroring`.

### Task 9: Token flow, trust bar and states

**Files:**
- Create: `apps/shell/src/frames/session.ts`, `apps/shell/src/features/trust-bar.tsx`, `apps/shell/src/features/states/state-panel.tsx`, `apps/shell/src/features/states/retry.ts`, `apps/shell/src/frames/shell-state.ts`
- Modify: `apps/shell/src/workspaces/provider.tsx`
- Test: `apps/shell/src/frames/session.test.ts`, `apps/shell/src/features/states/state-panel.test.tsx`, `apps/shell/src/features/states/retry.test.ts`

**Interfaces:**
- Produces:
  - `onFrameMessage(ws: Workspace, m: FrameToShellMessage, io: { bus: FrameBus; store: Store; setStatus; signOutRemote(origin, token): Promise<void> }): Promise<void>`:
    - `ready` → post `token` if the store holds one for this workspace, **then** `shell-state`, always in that order (spec §5.4, boot order). Status stays `loading` until the frame reports.
    - `signed-in {token}` after boot (idempotent) → status `ready`. `signed-out` after boot → drop the token, status `signed-out` (the trust bar shows over the frame's own page).
    - `signed-in {token}` → store it, status `ready`, end the trust bar.
    - `signed-out` → drop the token, status `signed-out`.
    - `title`, `unread` (clamp to an integer 0..1e6) and `route` → the provider.
  - `buildShellState(input): ShellStateMessage`: theme, insets, `visible` (true only for the current frame while `document.visibilityState === "visible"`, false for every frame when the shell is hidden), `othersUnread` (the sum over other, non-muted workspaces), `notifications` (`"unsupported"` when there's no `Notification`, `"blocked"` when denied, else `"off"`; PR4 replaces this), `installed`, `shortcuts` (= installed). It's sent on `ready` and whenever an input changes.
  - Insets: a fixed probe element with `padding: env(safe-area-inset-*)`, read once on load and on resize.
  - `retryDelays = [5_000, 15_000, 60_000]`, then every 300 000 ms; retry at once on `online`.
  - Frame load watchdog: no `ready` within 20 s of the iframe `load` event, or an iframe `error` → re-run `discover`. `unreachable` → status `unreachable`, otherwise leave the frame alone (it's the server's own page, design §6).
  - `open-popup {path}` (spec §7.3): the shell opens `frameUrl(origin, path, …)` plus `popup=1` with `window.open(url, "brownie-signin", "popup,width=480,height=680")`. It registers a one-off bus for that popup window (`source === popup`, `origin === ws.origin`) that accepts only `signed-in {token}`. It stores the token and posts `token` to the workspace's frame. A blocked `window.open` (null) sets the trust bar's "Your browser blocked the sign-in window…" line (design §4.3).
  - `remove(host)` and `signOut(host)` call `POST <origin>/api/auth/sign-out` with the bearer (`credentials: "omit"`). `signOut` first posts `sign-out` to a live frame.

- [ ] **Step 1: Write the failing tests:**
  - "the token goes before shell-state": `ready` with a stored token → `bus.post` calls are `token` then `shell-state`, in that order.
  - "a token is never sent to a frame that signed out": after `signed-out`, a following `ready` posts only `shell-state`.
  - "an expired token is dropped when the frame reports signed-out after boot".
  - "removing a workspace signs its session out on the server": a fake fetch receives `POST https://a.example/api/auth/sign-out` with `authorization: Bearer t`.
  - "hidden shell tells every frame it is not visible".
  - "a sign-in popup's token reaches only its own workspace": a `signed-in` from the popup window of a.example stores a.example's token and posts `token` to a.example's frame only. The same message from b.example's origin, or from a window that isn't the popup, is dropped.
  - state-panel: "Unreachable offers Try again and Open in its own tab" (roles and names). "Too old names the server's version" (text includes "runs Brownie 0.0.3").
  - retry: the delays sequence, and that `online` triggers at once (fake timers).
- [ ] **Step 2: Run.** FAIL. **Step 3: Implement.** **Step 4: Run.** PASS.
- [ ] **Step 5: Browser e2e (manual, recorded on the PR):** shell dev server plus a local server (`DATABASE_URL` on `<PGPORT>`, `PORT=<PORT>`, `BROWNIE_CLIENT_ORIGINS=http://localhost:<SHELLPORT>`). Using `playwright-core` with the Chromium the frame check used (ask the TL for its path), script `apps/shell/e2e/frame.e2e.ts` (run with `node --import tsx`):
  - add the server, sign up in the frame, land in the inbox;
  - navigate in the frame; the address bar mirrors;
  - Back steps inside the frame;
  - reload restores the workspace;
  - the console shows no CSP or Trusted Types violation.

  Attach screenshots. The script stays in the repo but isn't part of CI (no browser in CI).
- [ ] **Step 6: Commit** `feat(shell): token handoff, trust bar and workspace states`.

---

## PR3c: `feat/shell-chrome` (about 1,400 changed lines)

### Task 10: Rail and phone switcher

**Files:**
- Create: `apps/shell/src/chrome/rail.tsx`, `apps/shell/src/chrome/rail-tile.tsx`, `apps/shell/src/chrome/workspace-menu.tsx`, `apps/shell/src/chrome/switcher-drawer.tsx`, `apps/shell/src/chrome/phone-header.tsx`, `apps/shell/src/chrome/layout.tsx`
- Test: `apps/shell/src/chrome/rail.test.tsx`, `apps/shell/src/chrome/switcher-drawer.test.tsx`

**Interfaces:**
- Consumes: `WorkspacesContext`, `@/components/ui/tooltip`, `@/components/ui/drawer`, `@/components/ui/adaptive-menu` (right click, long-press, Menu key), and `@/components/confirm-dialog`.
- Produces:
  - `<Layout>`: from 768 px the rail plus the frames area; below it, frames full screen with the drawer.
  - `<Rail>`: a `role="toolbar"` with `aria-orientation="vertical"`, roving focus (↑/↓, Enter opens, Shift+F10 opens the menu), F6 moves between rail and frame, and a visually hidden "Skip to workspace" link first. Tile states per design §2.1: `aria-current="page"` on the selected tile, the unread pill text (`99+` cap), a muted ring, an attention chip. Tooltip lines: the name, the host only when names repeat, and the state.
  - `<WorkspaceMenu host>`: items in the design's order. Move up/down are omitted at the ends. Remove opens the confirm with the design's copy.
  - `<SwitcherDrawer>` opens on `open-switcher` from the frame, or from `<PhoneHeader>` on shell pages.

- [ ] **Step 1: Write the failing tests:**
  - "the selected workspace is marked current".
  - "unread shows a capped count": 120 → "99+".
  - "a muted workspace shows no number".
  - "arrow keys move focus along the rail and Enter opens".
  - "Move up is absent on the first workspace".
  - "Remove asks first and removes on confirm" (the store no longer has it; the next workspace opens).
  - "open-switcher from the frame opens the drawer on a phone" (`fake-match-media` from web tests, through the alias `@/test/fake-match-media`, allowed in test files only).
- [ ] **Step 2: Run.** FAIL. **Step 3: Implement.** **Step 4: Run.** PASS.
- [ ] **Step 5: Commit** `feat(shell): the workspace rail and phone switcher`.

### Task 11: App menu, theme, keys, unread polling, badge and title

**Files:**
- Create: `apps/shell/src/chrome/app-menu.tsx`, `apps/shell/src/lib/theme.ts`, `apps/shell/src/lib/keys.ts`, `apps/shell/src/lib/unread.ts`, `apps/shell/src/lib/installed.ts`
- Test: `apps/shell/src/lib/keys.test.ts`, `apps/shell/src/lib/unread.test.ts`, `apps/shell/src/chrome/app-menu.test.tsx`

**Interfaces:**
- Produces:
  - `isInstalled(): boolean` (`display-mode: standalone` or `window-controls-overlay`).
  - `workspaceForKey(e: { key: string; metaKey: boolean; ctrlKey: boolean }, installed: boolean, isMac: boolean, hosts: string[]): string | null`. Only ⌘ on Mac or Ctrl elsewhere, only digits 1–9, only installed. The same mapping serves the frame's `key` message.
  - `pollUnread(deps: { workspaces: Workspace[]; live: Set<string>; fetchImpl; now }): Promise<Record<string, number>>`: `GET <origin>/api/shell/unread` with the bearer, only for workspaces with a token and no live frame. It's run every 60 s while visible and on `focus`.
  - `badgeOf(workspaces, unread): number`: the sum over non-muted workspaces. It's applied with `navigator.setAppBadge`/`clearAppBadge` when present. `document.title = (badge ? "(" + badge + ") " : "") + (currentTitle || currentName)`.
  - `<AppMenu>` (with the frame's `open-notifications` ignored until PR4): no Notifications item yet (PR4 adds it with the sheet), Theme (System/Light/Dark radio, writes `bwn-shell-theme`), Install app (only when `beforeinstallprompt` was captured and not installed), About ("Brownie app <version> · contract 1").

- [ ] **Step 1: Write the failing tests:**
  - keys: ⌘2 on Mac installed → second host. Ctrl+2 on Mac → null. ⌘2 not installed → null. ⌘0 → null.
  - unread: "a workspace with a live frame is not polled" (fake fetch not called for it). "a muted workspace adds nothing to the badge". "a 401 marks the workspace signed out" (returns the status through a callback).
  - app-menu: "choosing Dark sets the theme on the document and every frame" (`shell-state.theme === "dark"` posted).
- [ ] **Step 2: Run.** FAIL. **Step 3: Implement.** **Step 4: Run.** PASS.
- [ ] **Step 5: Browser e2e:** extend `frame.e2e.ts` with two local servers on `<PORT>` and `<PORT>+1`. Add both. Unread from the hidden one updates its pill. ⌘2 in an installed-mode emulation switches. Back after a switch returns to the first workspace. Attach screenshots of the rail (light and dark) and the phone drawer.
- [ ] **Step 6: Commit** `feat(shell): app menu, theme, switch keys, unread and badge`.

---

## PR3d: `feat/shell-add-code` (about 1,000 changed lines)

### Task 12: The one-time code on the server

**Files:**
- Modify: `apps/server/src/auth/options.ts` (add `oneTimeToken({ storeToken: "hashed", expiresIn: 2, disableClientRequest: true, disableSetSessionCookie: true })` to `plugins`; in `hooks.before`, refuse `ctx.path === "/one-time-token/verify" && ctx.request` with 404 `not_found`)
- Create: `apps/server/src/http/fixed-window.ts`
- Modify: `apps/server/src/routes/shell.ts` (PR1's), `apps/server/src/auth/scope.ts` (`PUBLIC_ROUTES` gains `{ url: "/api/shell/claim", methods: ["POST"] }`), `packages/shared/src/shell-contract.ts` (`shellCodeResponseSchema`, additive; the claim schemas come from PR1a)
- Test: `apps/server/src/routes/shell-codes.test.ts`, `apps/server/src/http/fixed-window.test.ts`

**Interfaces:**
- Produces:
  - `POST /api/shell/codes` (session; no CORS) → 201 `{ url: string; expiresAt: string }`, with `url = clientOrigins[0] + "/add?server=" + host + "#code=" + code`, where host is `publicOrigin`'s host (with port). 409 `apps_off` when `clientOrigins` is empty.
  - `POST /api/shell/claim` `{ code }` → 200 `{ token, user: { name, email } }` (the claimed account, for the shell's toast, spec §5.3). The route runs `auth.api.verifyOneTimeToken({ body: { token: code } })` server-side (no request, so the client refusal doesn't apply), then `(await app.auth.$context).internalAdapter.createSession(user.id)`, and returns the new session's token as the bearer value (verify in the test that it works as `Authorization: Bearer`). Every failure is 400 `code_invalid` "This link has expired or was already used." Over the limit: 429 `rate_limited`.
  - `createFixedWindowLimiter({ limit: number; windowMs: number; now: () => number }): { hit(key: string): boolean }`. The claim uses `limit 10, windowMs 60_000`, keyed by `request.ip`.

- [ ] **Step 1: Write the failing tests** (`makeTestApp` and `sign-in-helpers`):
  - "a claimed code gives the device its own new session": mint as a signed-in user, claim with `origin: <client origin>` → 200. The token works on `GET /api/shell/unread` and differs from the minting session's token. The minting session still works. The response's `user` is the minting user's name and email.
  - "a code works once": a second claim → 400 `code_invalid`.
  - "an expired code is refused": fake clock past 120 s → 400 `code_invalid`.
  - "the plugin's own verify is closed to clients": `POST /api/auth/one-time-token/verify` → 404, and no session token appears in the body.
  - "a signed-out caller cannot mint": 401.
  - "with apps off the code is refused": `BROWNIE_CLIENT_ORIGINS=none` → 409.
  - "claims are rate-limited per address": 11th → 429.
  - fixed-window: a reset after the window (fake `now`).
- [ ] **Step 2: Run** `DATABASE_URL=postgres://postgres:postgres@127.0.0.1:<PGPORT>/postgres pnpm vitest run --project node apps/server/src/routes/shell-codes.test.ts apps/server/src/http/fixed-window.test.ts apps/server/src/auth/scope.test.ts`. FAIL.
- [ ] **Step 3: Implement.** **Step 4: Run.** PASS. Typecheck `@brownie/server`.
- [ ] **Step 5: Commit** `feat(server): one-time codes that add a server to the Brownie app`.

### Task 13: Open in the Brownie app, in apps/web

**Files:**
- Create: `apps/web/src/routes/sign-up_.app.tsx` (the full-screen step, path `/sign-up/app`), `apps/web/src/features/shell-app/open-in-app.ts`
- Modify: `apps/web/src/routes/sign-up.tsx` (after a successful invite sign-up, not bootstrap, not embedded, with `apps.origins` non-empty, navigate to `/sign-up/app`; otherwise to `/` as today), `apps/web/src/components/app-sidebar.tsx` (the user-menu item "Open in the Brownie app", only when `apps.origins` is non-empty and not embedded)
- Test: `apps/web/src/features/shell-app/open-in-app.test.tsx`, `apps/web/src/routes/sign-up.test.tsx` (extend the existing file if present)

**Interfaces:**
- Consumes: PR1's `useShellDiscovery()` (or the query giving `apps.origins` and the team name and icon) and `useEmbedded()`.
- Produces: `openInApp(): Promise<void>`, which `POST`s `/api/shell/codes` and then `window.open(url, "_blank", "noopener")`. The tab is opened synchronously in the click with `about:blank` and then navigated, so popup blockers allow it.

- [ ] **Step 1: Write the failing tests:**
  - "after an invite sign-up the app step comes before onboarding".
  - "the bootstrap owner goes straight on".
  - "with apps off there is no step and no menu item".
  - "Open in the Brownie app opens the minted link" (the fake `window.open` target ends with `#code=…`).
  - "Continue in the browser goes to onboarding".
- [ ] **Step 2: Run** `pnpm vitest run --project web <those files>`. FAIL. **Step 3: Implement** (copy: design §9.3 and §11). **Step 4: Run.** PASS.
- [ ] **Step 5: Commit** `feat(web): Open in the Brownie app after an invite`.

### Task 14: Contract tests over HTTP

**Files:**
- Create: `apps/shell/contract/server.ts`, `apps/shell/contract/http.contract.test.ts`, `apps/shell/contract/vitest.config.ts`
- Modify: `vitest.config.ts` (add the project `"apps/shell/contract"`: name `shell-contract`, environment `node`)
- Modify: `apps/shell/src/lib/api.ts` (create it: `fetchUnread`, `claimCode`, `signOutRemote`, all with `credentials: "omit"` and the bearer). Discovery comes from Task 4. The contract tests call **these same functions** with `fetchImpl` adding an `origin` header, so the shell's real client is what's tested.

**Interfaces:**
- `contractServer(): Promise<{ origin: string; clientOrigin: string; bearer: string; close(): Promise<void> }>`. With `CONTRACT_SERVER_URL` set (PR5's job), it uses that server, and signs up the first user through `POST /api/auth/sign-up/email` (the bootstrap) with `origin = CONTRACT_CLIENT_ORIGIN`. Otherwise it starts `makeTestApp` (imported by relative path from `apps/server/src/test/helpers.ts`, with `BROWNIE_CLIENT_ORIGINS=http://localhost:5999`) listening on port 0, and signs up the same way. One path for both.

- [ ] **Step 1: Write the tests** (each must fail if the server's side breaks):
  - "discovery answers any origin and says whether it is allowed": from the client origin → `allowed: true`, `Access-Control-Allow-Origin: *`, `Vary` includes `Origin`. From `https://other.example` → `allowed: false`. The body parses with `shellDiscoverySchema`.
  - "unread with a bearer from the client origin": 200 `{count: 0}`, `Access-Control-Allow-Origin` equal to the client origin.
  - "an internal route gives a client origin no CORS": `GET /api/agents` with the bearer and the client origin → no `access-control-allow-origin` header.
  - "push subscribe and delete with a bearer" (a fake endpoint and keys) → 201 then 204.
  - "sign-out with a bearer ends the token": unread → 401 afterwards.
  - "a code minted on the server is claimed from the shell" (local only: minting needs a cookie session on the server's origin; skipped with a reason when `CONTRACT_SERVER_URL` is set and the server predates the codes).
- [ ] **Step 2: Run** `DATABASE_URL=postgres://postgres:postgres@127.0.0.1:<PGPORT>/postgres pnpm vitest run --project shell-contract`. Make each test fail once by breaking its server rule locally (for example, drop `Vary` in the CORS hook), then restore.
- [ ] **Step 3: Commit** `test(shell): the HTTP contract against a real server`.

### Task 15: Claiming a code in the shell

**Files:** Modify `apps/shell/src/routes/add.tsx`, `apps/shell/src/workspaces/provider.tsx`. Test `apps/shell/src/features/add/claim.test.tsx`.

**Interfaces:**
- On `/add` load with `#code=<code>`: read the code, then immediately `history.replaceState(null, "", location.pathname + location.search)`, and keep it in memory. Nothing runs until Continue; then run the checks for `?server=`. On success, `claimCode(origin, code)`. On 200, `add(result, token)`, open the workspace (the frame's `ready` gets `token`), and show the toast "Added <team name> · signed in as <user.name> (<user.email>)." (CPO, the T13 guard; the shell's sonner toaster). On `code_invalid`, add without a token (the frame shows its sign-in under the trust bar).

- [ ] **Step 1: Write the failing tests:**
  - "the code leaves the address bar before it is claimed": in the fake fetch for claim, assert `location.hash === ""`.
  - "a claimed code opens the workspace signed in" (the store has the token).
  - "a claimed code says which account it signed in as": the toast text names the claim response's user name and email.
  - "an expired code falls back to the server's sign-in" (the store has no token; status `signed-out`).
- [ ] **Step 2: Run.** FAIL. **Step 3: Implement.** **Step 4: Run.** PASS.
- [ ] **Step 5: Browser e2e:** an invite sign-up on the local server's own tab → "Open in the Brownie app" → the shell opens signed in. Screenshot on the PR.
- [ ] **Step 6: Commit** `feat(shell): add a server from an invite without a second sign-in`.

## PR descriptions

Each PR follows `.github/pull_request_template.md`, links the spec and this plan, and lists its Approach decisions. PR3a: the component-sharing alias over a `packages/ui` move, **labelled a workaround**, linking issue #438 (the move after the rebrand lands). PR3b: TanStack or the hand router, whichever was needed and why. PR3d: better-auth's one-time token with a new session.

## Deferred from PR2 (signed links)

- Contract nits from PR1a, tightened in PR3a: `contractRangeSchema` doesn't require `min <= version`; `envelopeOf` returns bare `object`.
- `postTokenToOpener(token, {shellOrigin, v} | null, discovery, opener)` has no caller yet. The first popup provider calls it, with the popup URL's `embed` and `v` (ruling R6 on #435); it is not part of PR3.
- Canvas output (`renderIcon` / `renderMaskable`) can't run in jsdom: add a Playwright check if the repo gets browser tests.
- The shell's own workers' fetches (the shell's service worker) still need the bearer: PR4.
- A signed-link cache entry survives a mid-session 401 that isn't a sign-out (session revoked elsewhere): the cache clears on every sign-out and sign-in path, but not on a bare 401. Harmless (the server refuses the stale link), but a re-mint on the next sign-in is the only cleanup.
- The link lifetime is counted on the page's own clock from the moment the mint request goes out, and the server's `expiresAt` is not compared with it (a skewed clock would otherwise re-mint in a loop). If the server ever returns a shorter life than the requested `ttlS`, the client won't notice.
- Fastify's built-in 404 logs the raw URL without going through the `req` serializer; today `registerStatic` always installs its own not-found handler, so a signature can't reach the log. If that handler is ever removed, the log redaction needs a test for that path.
- The WebKit run of the cross-site check needs system libraries that this host lacks (see the PR's results table); run it on a machine that has them before the shell ships.
- Every mounted signed image re-mints about every 50 s and the browser downloads it again (the URL changes, so `max-age` and the ETag never hit). Minting attachment and download links at the click, and not refreshing an image that already loaded, would cut it. Low priority.
- An attachment chip's anchor has no `href` until its link is minted (and stays without one if the mint keeps failing): not focusable for that moment.
- The Biome raw-fetch rule names the bare globals `fetch`, `XMLHttpRequest` and `EventSource`; `window.fetch`, `globalThis.fetch` and `navigator.sendBeacon` still pass it. No code uses them; a stricter rule needs a Biome plugin.
- Signing the viewport socket was checked at the upgrade (the check agent has no browser, so the route answers 404 after auth); a full viewport frame over a signed link needs an agent with the Browser on.

## Deferred from PR3a (shell core)

- **PR3c:** the 48px phone `PageHeader` ("Brownie", no chevron) on the Add page comes with the switcher. The workspace list, "already added" and the too-old screens have no screenshot in PR3a: the rail is PR3c, nothing is stored until PR3b, and the schema floor (version >= 1) means a server below the shell's floor can't be produced.
- **PR3b:** a successful add ends at a "Checks passed" placeholder and stores nothing. The `/w/$host/$` route doesn't exist yet: `/` redirects there once the store has a workspace and the root not-found panel shows. `parseShellPath` accepts some paths that `frameUrl` refuses (`/.//evil`): callers must handle `FrameUrlError`. If a redirect-following discovery matters later: discovery uses `redirect: "manual"`, so a redirect reads as not-brownie.
- **PR3b/c:** `canonicalHost`'s dev branch and `frameUrl`'s localhost branches run only with `import.meta.env.DEV`; the production build drops them (a test passes `dev: false`).
- **Accessibility:** after a failed note check, focus moves to the field (whose description is the error) and a visually hidden `role="alert"` also announces it, so a screen reader may read the sentence twice. Verify with a real screen reader and drop one if so.
- **Browser check:** the shell under the production CSP with Trusted Types was loaded once in Chromium (no violations) against the built app; the full frame flow is PR3b's e2e.
- **Alias workaround:** the `@/` alias into apps/web is a workaround until the `packages/ui` move (#438). The Biome allow-list is `ui/*`, `confirm-dialog`, `lib/utils`, `tokens.css`, `wordmark`, `brand-paths`, `form-field`, `field-note` (not `AuthCard`: it reads this server's team identity), and relative imports into apps/web are refused too.
- **CI:** `scripts/build.mjs` now builds the shell, so CI's `pnpm build` runs `check-build`. The Cloudflare Pages project (deploy, DNS) is not part of this PR (tech lead, via Or).
- **Manifest:** no icons yet (no binaries committed); the installed-app icon comes with the later PRs (manifest icons → PR3c, R14).

## Deferred from PR3b (shell frames)

- **Popup token relay (R15):** a sign-in popup the shell opens (`open-popup`) has no opener (`about:blank`, `opener = null`, then the validated same-origin URL), so it can't navigate or post to the shell, and the shell does not relay a token from it. The frame-opened popup (opener = the frame) is the path that works. A relay through the shell lands with the first popup provider, with its own threat review.
- **PR3d:** `#code=` arrival: strip the fragment at load, keep the code in memory, claim on Continue; an expired code falls back to the frame's sign-in.
- **Router (D11):** TanStack Router stays, but workspace URLs are written through its history layer (`router.history.push/replace`), not `router.navigate`, which re-encodes the query (`%20` to `+`) and drops trailing slashes. The frame doesn't remount.
- **PR3c:** the unreachable panel's "Remove…" action and the workspace icon in the trust bar come with the rail and its menu. The `open-switcher`, `open-notifications` and `key` messages are accepted and ignored until then.
- **Frame reload race (residual):** the iframe `load` event ends a frame's boot, so after it nothing but the answer to the new document's `ready` (token, then shell-state) reaches that document. A cross-origin frame's navigation start can't be seen, though: a shell-state input that changes between an in-frame navigation's start and the new document's `load` can still post `shell-state` to it before its `ready`. And a `ready` with no document id is matched to a document by order (a `ready` after the loaded document's first counts as the next one's early `ready`), so a document that sends `ready` twice makes the next document's `load` keep its boot and skip the ready timeout.
- **Auto-retry** (done in PR3c): one timer per unreachable workspace, on screen or not.
- **Unrenderable hosts in the LRU:** a too-old or needs-newer-app workspace takes a live (LRU) slot while it renders no frame, only its state panel.
- **Persisting a signed-in add:** if the store refuses the write when a pending add signs in, the workspace stays usable in memory and nothing is shown.
- **Dev addresses:** in a dev build, `localhost:3233` is refused as a local address and only `http://localhost:3233` is accepted.
- **Browser e2e:** it isn't part of CI (no browser there). PR3c replaced its stand-ins with the real rail, a really stopped server and the Add flow.
- **Trusted Types** (done in PR3c): the e2e runs against the production build over https, with the built `_headers`.

## Deferred from PR3c (shell chrome)

- **`open-notifications`:** accepted and ignored: the Notifications sheet and the app menu's Notifications item are PR4's.
- **Non-live workspaces have no status:** a stored workspace without a live frame shows no state on the rail (only live frames have a status). Auto-retry and the unread poll (a 401 marks it signed out) cover them; a discovery check of every stored workspace on load is not done.
- **Installed-app keys in the e2e:** ⌘/Ctrl+1–9 in an installed window is checked in Chromium only (a real `PWA.install`); Firefox and WebKit can neither install nor emulate `display-mode`, and are skipped, not faked.
- **Not in the e2e:** the frame's own `open-switcher` from the server's team row on a phone (the drawer is opened from the shell's header there), and focus landing in the frame after a drawer switch (jsdom can't finish Vaul's exit animation).
- **Android long-press** fires `contextmenu` too, so the right-click path may open the same menu at the same moment; check on a real device. The shell's `@/` allow-list gained exactly `@/hooks/use-long-press-menu` (tech lead, on #435).
- **apps/web key forwarding (touches #439's code):** `global-shortcuts.tsx` now forwards ⌘/Ctrl+1–9 only with the platform's own modifier (Ctrl+2 on a Mac isn't a switch). The shell assumes the platform modifier and reads no modifier from the frame.
- **Copy not in design §11** (added for the chrome): "More actions" (the unreachable panel's ⋯), "Removing…", "Close" (the drawer's ✕), the unread aria label, and the refused-write toast "Couldn't save this server on this device. It works until you close the app." The About line shows the repository version (0.0.1), not the design's sample "1.0".
- **Drawer footer:** the Theme, About and Install rows have no leading icons (the §3.3 sketch shows them).
- **Phone header rule:** shown on shell pages and states, over a state panel and over a signed-out sign-in page, not over a live ready or loading frame, a pending add, or first run.
- **WebKit** reports the failed sign-out request of a removed, unreachable workspace as a `pageerror` (the shell catches it); it is noise.
- **The e2e needs fresh databases** for each run (the first sign-up bootstraps the owner); `apps/shell/e2e/serve.ts` generates its certificate at run time (nothing committed).
- **F6 from inside a frame:** F6 moves rail to frame (and the frame area back to the rail) only while the shell window has focus; once focus is inside a cross-origin frame the shell never sees the key, and the contract forwards only the digit keys. Closing the gap needs a contract addition.
- **Theme across windows:** a theme change in one shell window doesn't reach another open one until it reloads (no `storage` listener).
- **Store writes:** only the first signed-in write of a pending add surfaces a refused store write (a toast); a refused token refresh or `markSignedOut` write is still swallowed (the record in memory has the change).
- **Mac detection** differs by one case between the shell (`/^(mac|iphone|ipad|ipod|ios)/`) and apps/web's `isMac` (`/mac|iphone|ipad|ios/`): only iPod. One shared definition would remove it.
- **Rail menu:** a right-click opens the tile's menu beside the rail (the tile stays visible), a long-press at the press point. Pending add tile: it is the current workspace, so it draws at full opacity with the selection ring, not at 60%.
- **Drawer focus:** resetting `toFrame` on close is in code but untested (jsdom never unmounts Vaul's drawer).

## Deferred from PR3d (add code)

- **The claim's token form:** `POST /api/shell/claim` returns the new session's raw token. The bearer plugin accepts it (`requireSignature` is off, and a test proves `Authorization: Bearer` works), but `set-auth-token` gives the signed `token.sig` form. If the shell should always hold the signed form, sign it in the claim.
- **Plugin paths refused with 404:** `hooks.before` refuses both `/one-time-token/generate` and `/one-time-token/verify` for any client request (the plugin's `disableClientRequest` alone answers generate with 400). The code is 32 random bytes (`base64url`, 43 characters), not the plugin's default 32 alphanumerics.
- **Rate limit:** an in-memory fixed window per `req.ip` (one process, ADR 0013). A body that fails validation (empty or over 200 characters) is a normal 400 `validation_error` and isn't counted. Behind a proxy the limit keys on whatever `trustProxy` says.
- **A leftover code in the shell:** the code held from a `#code=` arrival is dropped on Continue, Cancel and "Open it". If the person leaves `/add` another way (rail, Back) it stays in memory until reload; it can only be claimed for the link's own host from a page whose URL still has that `?server=`, and expires in 120 s anyway.
- **Touch pointers:** a link arrival focuses Continue only with a fine pointer (existing behaviour, R17); on touch the person taps it.
- **A refused store write after a successful claim:** the form shows the storage failure and the claimed token is lost (the session expires on the server, or the person revokes it from their sessions).
- **A fallback add is the pending add** (nothing stored until it signs in), so the plan's "status `signed-out`" for an expired code reads, in the shell, as the pending add under the trust bar.
- **apps/web invite step:** the "shows once" flag is in memory (a reload or Back doesn't show it again). The tab is opened with `window.open("about:blank")` in the click, then `opener = null` and navigated (not the plan's `"noopener"` feature, which would return no handle).
- **Copy added (CPO-approved):** "Couldn't open the Brownie app. Try again."; the invite step says "Open this server in the Brownie app…" for the default team name; the server's 409 "This server doesn't allow the Brownie app." and 429 "Too many tries. Try again in a minute."
- **Contract tests:** `shell-contract` is a new vitest project that starts a real server on a free port and needs Postgres, like the other server tests; CI's test job already provides it. With `CONTRACT_SERVER_URL` set (PR5) the claim test skips when the server predates the codes.
- **e2e:** the add-code e2e is its own run (`--flow add-code`: one server, three ports) next to the existing shell flow, which this PR did not re-run end to end (the host's port budget). In WebKit the pinned Playwright image hangs on a server's own tab once apps/web's service worker runs, so that run blocks service workers there (a SKIP is printed); it needs a look by whoever owns the web app.
- **An expired code is not told apart from a used one** in the UI: both fall back silently to the frame's sign-in (the design's wording).
- **Phone toast offset:** the shell now defines the `--safe-*` variables that apps/web's toaster reads; other shared components that read apps/web-only variables would fail the same way, unchecked.
