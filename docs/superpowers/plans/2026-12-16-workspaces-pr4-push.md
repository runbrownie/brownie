# T-20 Workspaces: push per workspace (PR4a–PR4b) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each workspace in the Brownie app gets its own service worker scope and its own push subscription made with that server's VAPID key, and the server pushes to it directly. Pushes carry the unread count and the team name. The app has one permission ask, a Notifications sheet with a per-workspace Notify switch (mute removes the subscription), a badge summed over notifying workspaces, and notification clicks that open the right workspace and page.

**Architecture:**
- **PR4a** `refactor/push-worker` (about 900 changed lines; no behaviour change in the server's own UI except the payload fields):
  - The push logic in `apps/web/public/sw.js` moves into one shared, typed module, `packages/shared/src/push-worker/`, installed into a worker scope with an environment (`installWorker(self, env)`).
  - A Vite plugin, `@brownie/shared/sw-plugin`, bundles a worker entry into `/sw.js` at build and serves it in dev.
  - apps/web's `/sw.js` becomes `apps/web/src/sw/index.ts`, built by that plugin.
  - The server adds `unread` and `team` to push payloads, and prefixes titles with a non-default team name.
- **PR4b** `feat/shell-push` (about 1,300 changed lines): the shell's worker entry (one script at `/sw.js?v=<build>`, registered at `/` and at each `/w/<host>/`), subscribe, mute, unmute and remove, the CPO title rules, the badge, click routing, offline launch, the notify strip, the Notifications sheet and the real `shell-state.notifications`.
- Why one shared module: the server's worker and the shell's workers handle the same payloads (show, dismiss, close older, mark read). Two copies would drift, and the payload is contract (spec §9.1).

**Tech Stack:** TypeScript (worker, `lib: ["webworker"]`), Vite 8 programmatic `build()` for the worker bundle (IIFE, ES2022), IndexedDB, the Push and Notifications APIs, `navigator.setAppBadge`, Vitest with a fake worker scope.

**Spec:** `docs/superpowers/specs/2026-12-16-workspaces-design.md` §9 (also §5.2, §8.2, §8.5). Design: `docs/designs/workspaces-shell.md` §7, §11. Decisions: issue #435 (D8, D14, D20, D22).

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

- **Branches:** PR4a from the tip of PR3d's branch; PR4b from PR4a's.
- **Commands:**
  - `<PGPORT>` 5523+, `<PORT>` 3226+.
  - Node tests: `DATABASE_URL=postgres://postgres:postgres@127.0.0.1:<PGPORT>/postgres pnpm vitest run --project node <files>`.
  - Web: `pnpm vitest run --project web <files>`. Shell: `pnpm vitest run --project shell <files>`.
  - Typecheck per touched package (`pnpm --filter <pkg> exec tsc --noEmit`). Lint `pnpm biome check <dirs>`.
- **The payload is contract:** fields are only added, never renamed or removed:
  - Notification: `{ title, body, tag, key, newestId, url, itemIds, unread: number, team: string }`.
  - Dismiss: `{ type: "dismiss", tags, unread: number }`.
- **A notification push must always end in a visible notification** (iOS revokes otherwise). That rule is kept verbatim from today's `sw.js`, including the fallback.
- **Mute = no subscription.** A muted workspace is never subscribed. No worker ever drops a notification push silently.
- **Titles (CPO):**
  - The server prefixes `"<name> · "` only when the team name isn't the default.
  - A shell with 2 or more workspaces makes sure every title has a prefix, adding `"<workspace name> · "` when the server sent none.
  - When two workspaces share a name, the prefix becomes `"<name> (<host>) · "`.
- **The worker script** is one URL, `/sw.js?v=<build id>`, served `no-store`. Workspace registrations use scope `/w/<host>/`; the app registration uses `/`.
- **Measured gotcha (frame check, push A):** a page outside a registration's scope must wait on that registration's `active` worker (`registration.active`, or `installing`/`waiting` → `statechange` to `activated`), **never** `navigator.serviceWorker.ready`, which never resolves for a page outside the scope. The check also confirmed: two VAPID keys under `/w/a/` and `/w/b/` in one origin, the right worker per push, shared IndexedDB sums, and server A pushing to B's endpoint gets 404.

## Review Focus

1. **A push arrives for a workspace removed while offline.** The worker for that scope may still exist. It must still show a notification (iOS rule), and a click opens the app's last workspace, not a dead one. Test in Task 4.
2. **Two workspaces named "Brownie" both on the default name.** Their notifications must be told apart: "Brownie (a.example) · …" and "Brownie (b.example) · …". Test in Task 4.
3. **Permission granted, then the device switch turned off and on.** Every non-muted workspace resubscribes, and muted ones stay unsubscribed. Test in Task 5.
4. **The shell's token for a workspace expired (401) when the worker marks read on click.** The click must still open the page, with the 401 swallowed. Test in Task 4.
5. **The offline launch of the installed app** shows the app with its workspaces' "You're offline" states, not the browser's offline page. Test in Task 3 (the navigation fallback serves the cached `index.html`).

---

## PR4a: `refactor/push-worker`

### Task 1: The shared push-worker module and its build plugin

**Check first (proxy review B, 3/5):** use `vite-plugin-pwa` with `strategies: "injectManifest"` (your own TypeScript worker, bundled, precache list injected as `self.__WB_MANIFEST`, no workbox runtime needed) for both apps/web and the shell, instead of the custom plugin and `__SHELL_ASSETS__` below. Write the custom plugin only if injectManifest takes away control this plan needs (one script registered at several scopes, `?v=` URLs, dev serving), and say why in the PR's Approach. The tests below apply either way.

**Files:**
- Create: `packages/shared/src/push-worker/index.ts` (`installWorker`), `packages/shared/src/push-worker/notifications.ts` (`describe`, `dismissal`, `dismiss`, `closeOlder`, `sameOriginPath`; moved from `sw.js`), `packages/shared/src/push-worker/click.ts`, `packages/shared/src/push-worker/offline.ts`, `packages/shared/src/push-worker/types.ts`
- Create: `packages/shared/build/sw-plugin.ts`. Modify `packages/shared/package.json` (`exports["./sw-plugin"]`, `exports["./push-worker"]`)
- Create: `apps/web/src/sw/index.ts`, `apps/web/src/sw/tsconfig.json` (`lib: ["es2024", "webworker"]`)
- Delete: `apps/web/public/sw.js`. Modify: `apps/web/vite.config.ts` (add `serviceWorkerPlugin({ entry: "src/sw/index.ts" })`)
- Move and adapt: `apps/web/src/sw.test.ts` → `packages/shared/src/push-worker/worker.test.ts` (the same cases, driving `installWorker` on the existing fake scope instead of `vm`-loading the file)
- Test: also `packages/shared/build/sw-plugin.test.ts`

**Interfaces:**
- Produces:
  ```ts
  type WorkerEnv = {
    /** Path prefix for click URLs: "" for a server's own worker, "/w/<host>" in the shell. */
    base: string;
    /** Calls the server's API (the cookie for its own worker; the shell's bearer from IndexedDB). */
    api(path: string, init?: RequestInit): Promise<Response>;
    offline: { kind: "page"; cache: string; url: string } | { kind: "app"; cache: string; assets: string[]; index: string };
    /** The notification title to show for a payload. */
    title(payload: { title: string; team: string }): Promise<string>;
    /** Called with the payload's unread count, on every push. */
    unread?(count: number): Promise<void>;
    /** Where a click goes when the target is gone ("/" when unset). */
    fallbackUrl?(): Promise<string>;
    /** Whether this registration handles push (false for the shell's "/" registration). */
    push: boolean;
  };
  function installWorker(scope: ServiceWorkerGlobalScope, env: WorkerEnv): void;
  function serviceWorkerPlugin(opts: { entry: string; fileName?: string /* "sw.js" */; define?: Record<string, string> }): Plugin;
  ```
- The plugin calls Vite's `build()` with `{ configFile: false, build: { write: false, lib: { entry, formats: ["iife"], name: "sw" }, target: "es2022", minify: true } }` and emits the chunk as `sw.js`. In dev, a `configureServer` middleware serves the same bundle at `/sw.js`, rebuilt on change, with `content-type: text/javascript` and `cache-control: no-cache`.
- `apps/web/src/sw/index.ts`: `installWorker(self, { base: "", api: (p, i) => fetch(p, { ...i, credentials: "same-origin" }), offline: { kind: "page", cache: "bwn-offline-v1", url: "/offline.html" }, title: async (p) => p.title, push: true })`.
- `apps/server/src/static.ts` already serves `sw.js` with `no-cache` and a JS content type, and keeps doing so (it's now a build output).

- [ ] **Step 1: Move the tests first.** `worker.test.ts` keeps every case of today's `sw.test.ts` (offline page on 502/503/504 and network error, a dismiss closes only matching tags and newest ids, closeOlder, a push with bad JSON still shows the fallback, `sameOriginPath` refuses `//host`, `/\\host` and tabs, a click marks read and focuses or opens, report-dismissable on activate and on message). It adds:
  - "a click URL is prefixed with the base": base `/w/a.example`, payload url `/tasks/T-1` → `openWindow("/w/a.example/tasks/T-1")`.
  - "the API goes through the environment": the click's mark-read calls `env.api("/api/inbox/x/read", {method:"POST"})`.
- [ ] **Step 2: Run** `pnpm vitest run --project node packages/shared/src/push-worker/worker.test.ts`. FAIL (module missing).
- [ ] **Step 3: Implement** by moving the code. The comments explaining each rule (iOS, Chrome's budget, newest-id matching) move with it.
- [ ] **Step 4: Run.** PASS.
- [ ] **Step 5: Plugin test** `sw-plugin.test.ts`: "the build emits one self-contained sw.js": run the plugin's bundle function on a fixture entry importing `installWorker`. The output contains no `import ` statement and parses as a script (`new Function(code)` doesn't throw).
- [ ] **Step 6: Verify** `pnpm --filter @brownie/web build`: `apps/web/dist/sw.js` exists. Start the dev server and load `/sw.js` (200, JavaScript). In the browser, the server's own app still registers its worker, and `POST /api/push/test` shows a notification. Screenshot on the PR.
- [ ] **Step 7: Commit** `refactor(web): the push worker as one shared, typed module`.

### Task 2: Unread and team in every push, and the team-name prefix

**Files:**
- Modify: `apps/server/src/push/push-service.ts` (`Deps` gains `teamName: () => string | null`, null meaning the default. Each run reads `inbox.unreadCount(userId)` once and puts `unread` on notification and dismiss payloads. Notifications get `team` = the custom name or `""`, and the title becomes `"<name> · " + b.title` when custom.)
- Modify: `apps/server/src/push/sender.ts` (payload types), `apps/server/src/app.ts` (wire `teamName` from `TeamSettings`), `packages/shared/src/shell-contract.ts` (`pushNotificationPayloadSchema`, `pushDismissPayloadSchema`, additive)
- Test: `apps/server/src/push/push-service.test.ts` (extend)

**Interfaces:**
- Produces: the payload shapes in Global Constraints.

- [ ] **Step 1: Write the failing tests:**
  - "a custom team name leads the push title": with `teamName: () => "mindmount"`, the sent title is `"mindmount · " + <the burst title>`, and `team === "mindmount"`.
  - "the default team name adds no prefix": `teamName: () => null` → the title is unchanged and `team === ""`.
  - "every push carries the unread count": two unread items → `unread === 2` on the notification. A dismiss after a read carries the new count.
  - "the payload still parses as the contract says": the sent payload parses with `pushNotificationPayloadSchema`.
- [ ] **Step 2: Run** `DATABASE_URL=postgres://postgres:postgres@127.0.0.1:<PGPORT>/postgres pnpm vitest run --project node apps/server/src/push/push-service.test.ts`. FAIL.
- [ ] **Step 3: Implement.** **Step 4: Run.** PASS. Typecheck server and shared.
- [ ] **Step 5: Commit** `feat(server): pushes carry the unread count and the team name`.

---

## PR4b: `feat/shell-push`

### Task 3: The shell's worker and its registrations

**Files:**
- Create: `apps/shell/src/sw/index.ts`, `apps/shell/src/sw/tsconfig.json`, `apps/shell/src/push/registrations.ts`
- Modify: `apps/shell/vite.config.ts` (`serviceWorkerPlugin({ entry: "src/sw/index.ts", define: { __SHELL_ASSETS__: <the build's asset list, injected in generateBundle> } })`), `apps/shell/src/lib/store.ts` (add the store `unread`, keyed by host: `{ host, count }`, plus `setUnread(host, n)` and `unreadAll()`; database version 2)
- Modify: `apps/shell/vite/headers-plugin.ts` (`/sw.js` gets `no-store`, which already covers it if listed)
- Test: `apps/shell/src/sw/shell-worker.test.ts`, `apps/shell/src/push/registrations.test.ts`

**Interfaces:**
- Produces:
  - `scopeHost(scope: string): string | null`: `https://web.runbrownie.com/w/a.example/` → `"a.example"`; `/` → null.
  - Worker env for a workspace scope:
    - `base = "/w/" + host`;
    - `api` adds `authorization: Bearer <token from the store>` and `credentials: "omit"`, against `workspace.origin + path`;
    - `offline = { kind: "app", cache: "bwn-shell-<build>", assets: __SHELL_ASSETS__, index: "/index.html" }` (navigations are network-first, falling back to the cached `index.html`);
    - `unread = (n) => store.setUnread(host, n).then(setBadgeFromStore)`;
    - `title` = Task 4's rule;
    - `fallbackUrl` = `"/"`;
    - `push: true`.

    For the `/` registration: the same offline env, `push: false`, no API.
  - `registerApp(): Promise<void>` registers `/sw.js?v=<build>` with scope `/`. `registerWorkspace(host): Promise<ServiceWorkerRegistration>` uses scope `/w/<host>/`. `unregisterWorkspace(host): Promise<void>`.
  - `setBadgeFromStore()`: the sum of `unread` over non-muted workspaces → `navigator.setAppBadge(n)` (or `clearAppBadge()` at 0) where present.

- [ ] **Step 1: Write the failing tests:**
  - "a workspace worker reads its host from its scope".
  - "the app registration never subscribes to push" (`registerApp` never calls `pushManager.subscribe`; it has no subscription, so it never receives a push).
  - "an offline navigation gets the cached app" (fake cache with `/index.html`, network rejects → the response body is the cached index).
  - "a push updates that workspace's unread and the badge excludes muted ones" (two workspaces, one muted; a push with `unread: 3` for the other → `setAppBadge(3)`).
  - "removing a workspace unregisters its worker" (`registrations.test.ts`).
- [ ] **Step 2: Run** `pnpm vitest run --project shell apps/shell/src/sw/shell-worker.test.ts apps/shell/src/push/registrations.test.ts`. FAIL. **Step 3: Implement.** **Step 4: Run.** PASS.
- [ ] **Step 5: Commit** `feat(shell): one worker per workspace scope, and an offline launch`.

### Task 4: Titles, clicks and the CPO's prefix rules

**Files:** Create `apps/shell/src/push/title.ts`, `apps/shell/src/push/click.ts`. Test `apps/shell/src/push/title.test.ts`, `apps/shell/src/push/click.test.ts`.

**Interfaces:**
- Produces:
  - `notificationTitle(p: { title: string; team: string }, ws: { name: string; host: string }, all: { name: string; host: string }[]): string`:
    - With fewer than 2 workspaces → `p.title`.
    - Otherwise the prefix name is `p.team || ws.name`. When another workspace in `all` has the same name, the prefix becomes `"<name> (<host>) · "`.
    - When `p.team` is non-empty, the server's `"<team> · "` prefix is replaced rather than doubled.
  - The click handler (used by the worker env): `clickTarget(base: string, url: string, exists: boolean): string` → `base + sameOriginPath(url)` when the workspace exists, else `"/"`. Focusing: `matchAll({ type: "window", includeUncontrolled: true })`. Prefer a window of this origin, and `postMessage({ type: "open", path })` to it. The shell page listens and routes to `path` (switching workspace, the one `pushState`). Otherwise `openWindow(path)`.
  - The shell page listener lives in `apps/shell/src/push/open-listener.ts`: `onWorkerOpen(open)`. When the target workspace's frame is live, it switches to it and posts `navigate {path}` to the frame (no reload). Otherwise it opens the workspace at that path.

- [ ] **Step 1: Write the failing tests** with `test.each`:
  - Title: one workspace with the default name → `"@cto: Needs a secret"` unchanged. Two workspaces, server sent no team → `"Brownie · @cto: …"`. Two named "Brownie" → `"Brownie (b.example) · @cto: …"`. Two workspaces, team "mindmount" sent → `"mindmount · @cto: …"`, not doubled. Two "mindmount" with team sent → `"mindmount (a.example) · @cto: …"`.
  - Click:
    - "a click opens the workspace's page" → `/w/a.example/tasks/T-1`.
    - "a click for a removed workspace opens the app".
  - "a click for a live workspace navigates its frame without reloading it" (`navigate` posted; the iframe `src` unchanged).
    - "an expired token does not stop the click": `env.api` resolves to 401 for mark-read, and the window is still focused or opened.
- [ ] **Step 2: Run.** FAIL. **Step 3: Implement.** **Step 4: Run.** PASS.
- [ ] **Step 5: Commit** `feat(shell): notification titles and clicks per workspace`.

### Task 5: Subscribe, mute, unmute, remove

**Files:** Create `apps/shell/src/push/subscriptions.ts`. Modify `apps/shell/src/workspaces/provider.tsx` (`setMuted`, `remove`, `add` call into it). Modify `apps/shell/src/lib/api.ts` (`subscribePush`, `deletePush`). Modify `biome.json` (allow `@/features/notifications/device-name` in the shell). Test `apps/shell/src/push/subscriptions.test.ts`.

**Interfaces:**
- Produces:
  - `subscribeWorkspace(ws: Workspace, key: string): Promise<string>` (it returns the subscription id): `registerWorkspace(host)`, then `pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })`, then `POST <origin>/api/push/subscriptions` with the bearer and `{ endpoint, keys, deviceName: deviceName(), timeZone }`, then `store.put({...ws, pushSubscriptionId})`, then post `report-dismissable` to that registration's active worker.
  - `unsubscribeWorkspace(ws): Promise<void>`: `DELETE /api/push/subscriptions/:id` (errors swallowed), then `subscription.unsubscribe()`, then clear `pushSubscriptionId`.
  - `turnOn(current: Workspace, others: Workspace[], keys: Record<string,string>): Promise<void>`: the **first** call in the tap handler is the current workspace's `pushManager.subscribe` (it prompts; Safari requires it first, T-19), with no separate `requestPermission`. Then the others subscribe in sequence. Muted ones are skipped.
  - `setDevice(on: boolean)`: on → subscribe all non-muted; off → unsubscribe all (mute flags kept).
  - Mute → `unsubscribeWorkspace`. Unmute → `subscribeWorkspace` (when the device is on and permission is granted). Remove → unsubscribe, `unregisterWorkspace`, sign out (PR3b).
  - After a workspace is added while the device is on and permission granted → subscribe it silently (design §7.2).

- [ ] **Step 1: Write the failing tests** (fake `pushManager` and fetch):
  - "turning on subscribes the current workspace first" (call order).
  - "a muted workspace is never subscribed".
  - "muting removes the subscription on the server and in the browser" (DELETE sent, `unsubscribe` called).
  - "device off then on resubscribes every non-muted workspace".
  - "each workspace subscribes with its own server's key and registers with its own server" (crossing test for T9: workspace A's subscription is POSTed only to A's origin, with A's key).
  - "a new workspace subscribes silently when notifications are on".
- [ ] **Step 2: Run.** FAIL. **Step 3: Implement.** **Step 4: Run.** PASS.
- [ ] **Step 5: Commit** `feat(shell): push subscriptions per workspace, mute and unmute`.

### Task 6: The notify strip, the Notifications sheet and `shell-state.notifications`

**Files:** Create `apps/shell/src/push/notify-strip.tsx`, `apps/shell/src/push/notifications-sheet.tsx`, `apps/shell/src/push/device-state.ts`. Modify `apps/shell/src/chrome/app-menu.tsx` (the Notifications item), `apps/shell/src/frames/session.ts` (`open-notifications` opens the sheet; `notifications` in `shell-state` from `deviceState()`). Test `apps/shell/src/push/notify-strip.test.tsx`, `apps/shell/src/push/notifications-sheet.test.tsx`, `apps/shell/src/push/device-state.test.ts`.

**Interfaces:**
- Produces:
  - `deviceState(): "on" | "off" | "blocked" | "install-first" | "unsupported"` (install-first is iOS Safari not installed).
  - `<NotifyStrip workspaceName>`: shown above the frame after the first sign-in while permission is undecided. "Not now" hides it 14 days, the second time for good (`AppSettings.stripDismissedAt` and `stripDismissals`).
  - `<NotificationsSheet>`: a right sheet (`@/components/ui/sheet`) or a phone drawer, with the device switch, one Notify switch per workspace with Send a test (`POST /api/push/test` with the bearer) on rows that are on, and the design's §7.3 copy.

- [ ] **Step 1: Write the failing tests:**
  - "the strip appears once a workspace signs in and permission is undecided".
  - "Not now twice hides it for good".
  - "a Notify switch off mutes that workspace" (the subscription is removed).
  - "open-notifications from a frame opens the sheet".
  - "the frame is told the device state" (`shell-state.notifications === "blocked"` when denied).
- [ ] **Step 2: Run.** FAIL. **Step 3: Implement.** **Step 4: Run.** PASS.
- [ ] **Step 5: Browser check (manual, recorded on the PR):** in headed Chromium with a persistent profile (T-19's method: `spikes/client-app/scripts/push3.mjs` on branch `spike/client-app` shows how), against two local servers:
  - turn on, and both workspaces subscribe with one prompt;
  - `POST /api/push/test` on each server shows a notification titled per the rules;
  - mute one, and its test push no longer arrives (its subscription is gone).

  Real devices are Or's check; don't wait for it.
- [ ] **Step 6: Commit** `feat(shell): one notification ask and the Notifications sheet`.

## PR descriptions

PR4a: Approach "one shared worker module built by a Vite plugin, rather than two copies of sw.js, because the payload is contract and both workers must handle it the same way." PR4b: say that mute removes the subscription (iOS), and that the push service doesn't enforce VAPID binding, so isolation is one subscription per server.

## Deferred from PR4a (push worker)

- **vite-plugin-pwa `injectManifest` was tried and not used.** It builds a worker from TypeScript, but it pulls `workbox-build` (about 130 MB of dependencies and lockfile churn) for an empty precache list (apps/web precaches only the offline page), emits an ES module by default and serves a module worker with imports in dev (the contract is one classic script with no imports), and names the output after the source file. The custom plugin is about 100 lines. PR4b's shell worker (one script, several scopes, `?v=`) uses the same plugin.
- **The WebKit hang from PR3d is not reproduced.** In the pinned Playwright image (v1.65.1, WebKit), apps/web's own tab loads, its worker activates and the tab keeps answering with: a minimal page and an empty worker; apps/web with an empty worker; apps/web with the old `sw.js`; apps/web with the new built worker; and apps/web opened with `window.open` + `opener = null` from another origin. All over `http://localhost`. PR3d's hang was in the add-code e2e (https fronts, hosts-mapped names, the shell's frames), which was not re-run: whoever owns the shell e2e should try it again with service workers on, now that the worker is the new one. It isn't evidence against WebKit itself, only that the worker and a plain tab are not the cause.
- **`env.unread` that never settles** keeps the push event's `waitUntil` open until the browser times it out (it never delays or blocks the notification). PR4b's `unread` writes to IndexedDB, which settles.
- **A `push: false` registration** (the shell's "/" one) registers no push listener, so a stray push there shows nothing; it never subscribes.
- **Headless Chromium can't subscribe to a real push service** ("permission denied"), so the smoke test used a local https stand-in as the subscription endpoint, decrypted the server's real push, and delivered it to the worker over CDP.
- **`env.title` has no timeout** (whole-branch review): a title that never settles keeps `showNotification` from being called, which would break the iOS rule. apps/web's title resolves at once; PR4b's reads workspace names from IndexedDB, so race it against a short timer that falls back to the payload's title, with a test.
- **Plugin watch gaps (dev/watch only):** a file edited while the first dev build is still running is not watched until another change; `generateBundle` does not `addWatchFile`, so `vite build --watch` does not rebuild the worker on a push-worker change; the plugin's `generateBundle` emit has no unit test (the build check covers it).
- **Nits:** `unread` accepts non-integer counts where the contract says int; `customTeamName` compares case-sensitively, so a team named "brownie" gets a prefix.
- **A push to a removed workspace (review focus 1) needs PR4b's env** to check the host is still stored at click time (the tech lead's ruling on #435).

## Deferred from PR4b (shell push)

- **The WebKit hang is WebKit's, not ours (R30, ruled R35).** In the pinned image (WebKit 27.2), `--flow add-code` with service workers on stops answering a server's own tab at "the user menu on A's own tab" (a 30 s click timeout, then nothing). It hangs the same with the server's `sw.js` replaced by an empty script, and with both the server's and the shell's workers empty; with service workers blocked the flow passes 20/20. A small https page on the same self-signed certificate and hosts-mapped name, with an empty or a pass-through worker, does not hang. The shell flow shows it too: with the shell's worker registered (even an empty script) WebKit stops answering at the tile menu's Mute (the screenshot times out), while with `navigator.serviceWorker.register` stubbed to never settle, or service workers blocked, the flow passes 54/54 (2 skips). So the e2e blocks service workers in WebKit in both flows, and says why. Real Safari gets a manual pass on PR5's release checklist.
- **Real-browser limits of the push run (Chromium, headless).** The push service and the permission prompt are stubbed (the server's real push, its encryption and the worker's push handler are real; the stand-in endpoint is local https and the plaintext reaches the worker over CDP). Notification clicks are synthetic events (CDP cannot click one; `focus()` needs a user gesture), and `setAppBadge` cannot be observed headless: the check is the IndexedDB `unread` row it is set from. One `401` in the shell console during the run was not traced.
- **IndexedDB v1 to v2 with an old tab open.** The upgrade proceeds (v1 code closes on `versionchange`), but the old tab's connection is closed, so its later writes fail until it reloads. Fine before release.
- **Focus after overlay hand-offs.** "Show me how" (sheet to Add to Home Screen drawer) and the phone footer's Notifications row (switcher to sheet) close one overlay and open another, so focus returns to a removed button and lands on `body`.
- **The notify strip doesn't hide when permission is granted in the browser's site settings while the device switch is off.** It reads `Notification.permission` during render and nothing re-renders it; Turn on still works without a prompt.
- **Offline in a workspace scope after a deploy (limit of the fix).** An old workspace worker serves the newer build's index and assets from another `bwn-shell-*` cache; a root-level file that is new in the newer build and outside the build's folders isn't served offline by it until that worker updates.
- **The page title's count** comes from the in-memory counts (seeded from the store at start, written through to it); a push that arrives while the page is open updates the store and the badge, but not the title, until the next frame report or poll.
- **A frame's `signed-out`** unsubscribes with a token-less record, so it never sends a DELETE; it relies on the server deleting the row with the session.
- **The worker build id** uses `Date.now()`, so two builds of one commit (the tarball and Pages) get different worker URLs and cache names.
- **PR4a's nits still open:** `customTeamName` is case-sensitive; the sw-plugin watch gaps (dev/watch only).
- **Held switches' thumb (designer's nit, not blocking).** With the device off (or install-first) the row switches are `aria-disabled` with a `muted-foreground` thumb, which looks a little heavier than the enabled-but-off device switch's dark thumb. DESIGN.md: a held control never looks heavier than an enabled one. Give them the normal off-thumb colour and mute the workspace name instead, as the held checkbox does.
