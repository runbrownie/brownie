# Workspaces PR1: server, contract and embedded mode — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**PR1 is split in two** (an estimated ~3,000 changed lines without generated files, over the ~1,500 rule):
- **PR1a, server and contract** (Tasks 1–8, ~1,450 lines): on branch `spec/workspaces` (draft PR #434, which already holds the spec). Client origins, CORS, frame-ancestors, `shell-contract.ts`, `/api/shell`, `/api/shell/unread`, team name, team icon, manifest/favicon, bearer renewal.
- **PR1b, web** (Tasks 9–16, ~1,550 lines): branch `feat/workspaces-embedded`, stacked on `spec/workspaces`. Settings → Team (Workspace group with crop, read-only Apps group), the team identity in titles and auth pages, and embedded mode.
The boundary: PR1b only consumes HTTP routes and `@brownie/shared` exports that PR1a adds. Nothing in PR1a imports from apps/web.

**Goal:** A Brownie server that an allowed Brownie app can discover, frame and receive a token from, with a team name and icon, and a web UI that runs in embedded mode when framed by that app.

**Architecture:** One origins module (`apps/server/src/auth/origins.ts`) owns which origins are allowed, and feeds better-auth, a CORS hook limited to the contract routes, `frame-ancestors`, and discovery. The contract's shapes live in one Zod module, `packages/shared/src/shell-contract.ts`. Embedded mode in apps/web is one module, `lib/embedded.ts` (state, message bus, checks), that components read through hooks.

**Tech Stack:** Fastify 5, better-auth 1.7 (`bearer` plugin), Drizzle + Postgres 18, Zod 4, React 19 + TanStack Router/Query, vitest (+ jsdom for web), Biome.

**Spec:** `docs/superpowers/specs/2026-12-16-workspaces-design.md` (§4.1–§4.5, §5, §7). Design: `docs/designs/workspaces-shell.md` (CPO rulings at its top win; §8, §9.1, §9.2, §3.2). Decision log: issue #435.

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

## Commands (used by every task)

Set once per shell, from your own brief (`<PGPORT>` is 5523+, with your container's credentials):

```bash
export DB="postgres://postgres:postgres@127.0.0.1:<PGPORT>/postgres"
```

- Server or shared test: `DATABASE_URL=$DB pnpm vitest run <files…>`
- Web test (jsdom; no DB, but pin it anyway): `DATABASE_URL=$DB pnpm vitest run <files…>`
- Typecheck: `pnpm --filter @brownie/server exec tsc --noEmit`, `pnpm --filter @brownie/web exec tsc --noEmit`, `pnpm --filter @brownie/shared exec tsc --noEmit` (only the packages you touched)
- Lint: `pnpm biome check <files…>`
- Migration (Task 6 only): `DATABASE_URL=$DB pnpm db:generate`
- Commit: `env -u GIT_AUTHOR_NAME -u GIT_AUTHOR_EMAIL -u GIT_COMMITTER_NAME -u GIT_COMMITTER_EMAIL git commit -m "…"`

## Global Constraints

- `BROWNIE_CLIENT_ORIGINS`: unset → `["https://web.runbrownie.com"]`; `none` → `[]`; else a comma list. Each entry must be `https:` with no path, query or credentials, stored as `new URL(x).origin`. Outside production `http://localhost:<port>` is also accepted. Any other value is a `ConfigError` at boot.
- Contract version: `SHELL_CONTRACT_VERSION = 1`, discovery `contract: { version: 1, min: 1 }`.
- postMessage envelope: `{ brownie: "shell", v: number, type: string, ...payload }`. Unknown types and fields are ignored.
- Team name: trimmed, at most 40 characters, no control or bidi characters (`hasUnsafeText`). Empty or missing reads as `"Brownie"`, derived and never stored.
- Icon: PNG only. `icon` exactly 256×256 and `maskable` exactly 512×512, each at most 256 KB (262,144 bytes). Error 400 `invalid_icon` with "This image couldn't be used." (the client's own checks carry the design's copy)
- Copy is the design's §11, with the CPO's ruling for the Apps group: "Allow the Brownie app: On/Off", "Set in this server's configuration."
- Tests follow AGENTS.md: observable behaviour, a crossing test for every boundary, no class or style assertions, no existence-only tests.

## Review Focus

1. **A `BROWNIE_CLIENT_ORIGINS` entry with a trailing slash or path** (`https://web.runbrownie.com/`): a person expects it to work like the bare origin, and a path to be refused. Task 1 tests both.
2. **A framed UI whose `embed` origin isn't allowed, or which is framed by an allowed origin that never answers**: it must behave exactly like its own tab and post nothing more than `ready`. Task 12 tests both.
3. **A message from the right origin but another window** (e.g. a popup the shell opened): dropped. Task 11 tests it.
4. **An icon upload that is a renamed JPEG, a 257×256 PNG, or 300 KB**: refused with the one sentence, and the old icon is kept. Task 6 tests all three.
5. **The team name set to whitespace or with a bidi override**: whitespace reads as "Brownie", bidi is refused. Task 5 tests both.

---

# PR1a: server and contract (branch `spec/workspaces`)

### Task 1: Client origins in config and the origins module

**Files:**
- Modify: `apps/server/src/config.ts` (env schema, `Config.clientOrigins: string[]`)
- Modify: `apps/server/src/auth/origins.ts`
- Modify: `apps/server/src/ws/upgrade-auth.ts` (use `ownOrigins`)
- Modify: `apps/server/src/auth/auth.ts` (better-auth gets `trustedOrigins`; check how it is passed today)
- Test: `apps/server/src/config.test.ts`, `apps/server/src/auth/origins.test.ts`

**Interfaces:**
- Produces, in `auth/origins.ts`:
  - `ownOrigins(config: Config): string[]`, today's `trustedOrigins` body
  - `clientOrigins(config: Config): string[]`, i.e. `config.clientOrigins`
  - `trustedOrigins(config: Config): string[]`, own ∪ client, deduplicated
  - `isClientOrigin(config: Config, origin: string | undefined): boolean`
  - `DEFAULT_CLIENT_ORIGIN = "https://web.runbrownie.com"`

- [ ] **Step 1: Write the failing tests.**
  - `config.test.ts` uses `test.each`, calling `loadConfig({...base, BROWNIE_CLIENT_ORIGINS: x})`:
    - unset → `["https://web.runbrownie.com"]`
    - `"none"` → `[]`
    - `"https://a.example, https://b.example:8443"` → both origins
    - `"https://web.runbrownie.com/"` → `["https://web.runbrownie.com"]`
  - `test.each` for refusals, each throws `ConfigError` whose `issues` mention `BROWNIE_CLIENT_ORIGINS`: `"http://a.example"`, `"https://a.example/path"`, `"https://u:p@a.example"`, `"not a url"`.
  - "outside production http://localhost:5174 is accepted"; "in production http://localhost:5174 is refused" (`NODE_ENV: "production"` with the other production requirements of the base env).
  - `origins.test.ts`:
    - "a client origin is trusted for better-auth but not for the WebSocket check": `trustedOrigins` contains it, `ownOrigins` doesn't.
    - "isClientOrigin is false for the server's own origin and for undefined".
- [ ] **Step 2: Run them and see them fail.** `DATABASE_URL=$DB pnpm vitest run apps/server/src/config.test.ts apps/server/src/auth/origins.test.ts`. Expected: FAIL (`clientOrigins` is undefined).
- [ ] **Step 3: Implement.**
  - Parse in the env schema with a `.transform`. Issues go through the existing `issues.push` path.
  - `checkUpgrade` (`ws/upgrade-auth.ts`) switches to `ownOrigins`.
  - better-auth's `trustedOrigins` param stays `trustedOrigins(config)`, which now includes client origins.
- [ ] **Step 4: Run them and see them pass.** Then run `apps/server/src/ws/ws.test.ts` and `apps/server/src/auth/auth.test.ts`, which must still pass.
- [ ] **Step 5: Add to `.env.example`** a commented `# BROWNIE_CLIENT_ORIGINS=https://web.runbrownie.com` line with a one-line explanation. Commit: `feat(server): allowed client origins (BROWNIE_CLIENT_ORIGINS)`.

### Task 2: `shell-contract.ts` (every v1 shape)

**Files:**
- Create: `packages/shared/src/shell-contract.ts`
- Modify: `packages/shared/src/index.ts` (`export * from "./shell-contract.ts";`)
- Test: `packages/shared/src/shell-contract.test.ts`

**Interfaces (produces; the later PRs import these names):**
- `SHELL_CONTRACT_VERSION = 1`, `SHELL_CONTRACT_MIN = 1`
- `shellDiscoverySchema`: `{ contract: { version: int ≥1, min: int ≥1 }, server: { version: string }, origin: string, team: { name: string, iconUrl: string | null, maskableIconUrl: string | null }, push: { key: string }, allowed: boolean, apps: { origins: string[] } }`. It is **not strict** (unknown fields pass), and the same rule holds for every schema here.
- `shellUnreadSchema = { count: int ≥ 0 }`
- `shellClaimBodySchema = { code: string(1..200) }`, `shellClaimResponseSchema = { token: string, user: { name: string, email: string } }` (spec §5.2). Defined now; the routes land in PR3.
- `frameToShellSchema`: a discriminated union on `type`:
  - `ready {contract: {version, min}}` (no `signedIn`: the frame can't know before the handshake. The shell answers with `token`, if held, then `shell-state`, in that order. Comment this on the schemas.)
  - `signed-in {token: string(1..512)}`
  - `signed-out {}`
  - `route {path}`
  - `title {title: string(0..200)}`
  - `unread {count: int 0..1_000_000}`
  - `open-popup {path}`
  - `open-switcher {}`
  - `open-notifications {}`
  - `key {key: "1"|…|"9"}`
  - Every `path` is a string of at most 2048 characters starting with `/` and not `//` or `/\`.
- `shellToFrameSchema`: a discriminated union:
  - `shell-state {theme: "light"|"dark", insets: {top,right,bottom,left: number 0..200}, visible: boolean, othersUnread: int ≥0, notifications: "on"|"off"|"blocked"|"install-first"|"unsupported", installed: boolean, shortcuts: boolean}`
  - `token {token}`
  - `navigate {path}`
  - `sign-out {}`
- `envelopeOf(v: number, msg: FrameToShell | ShellToFrame): object` adds `brownie: "shell", v`.
- `parseEnvelope<T>(data: unknown, schema: ZodType<T>, v: number): T | null` returns null unless `data.brownie === "shell"` and `data.v === v`, and the message parses. An unknown `type` → null.
- `pushNotificationPayloadSchema`: today's `{ title, body, tag, key, newestId, url, itemIds }` plus optional `unread: int ≥0` and `team: string`.
- `pushDismissPayloadSchema = { type: "dismiss", tags: [string, string][], unread?: int ≥0 }`.
- Types: `ShellDiscovery`, `FrameToShell`, `ShellToFrame`, `PushNotificationPayload`, `PushDismissPayload`.
- The header comment is the **contract changelog**: `v1 (2026-12-16): initial.`

- [ ] **Step 1: Write the failing tests.**
  - "a message with an unknown type is ignored, not an error" → `parseEnvelope({brownie:"shell",v:1,type:"nope"}, frameToShellSchema, 1)` is `null`.
  - "a message for another version is ignored" (`v: 2`) → `null`.
  - "a route path that leaves the origin is refused", `test.each` over `"//evil.example/x"`, `"/\\evil"`, `"https://evil.example/"`, `"x"` → `null`.
  - "unknown fields are kept compatible": `shell-state` with an extra `foo: 1` parses.
  - "key accepts only 1–9": `"0"` and `"k"` → `null`.
  - "the server's push payload today parses with the contract schema": feed the literal shape `push-service.ts` builds (copy the field list).
- [ ] **Step 2: Run** `DATABASE_URL=$DB pnpm vitest run packages/shared/src/shell-contract.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** the module as listed.
- [ ] **Step 4: Run and pass. Typecheck `@brownie/shared`.**
- [ ] **Step 5: Commit** `feat(shared): the shell contract v1 module`.

### Task 3: CORS hook for the contract routes

**Files:**
- Create: `apps/server/src/http/cors.ts`
- Modify: `apps/server/src/app.ts` (register `corsHook(app)` right before `authScope(app)` at line ~310)
- Test: `apps/server/src/http/cors.test.ts` (with `makeTestApp`)

**Interfaces:**
- Produces:
  - `CONTRACT_CORS_ROUTES: readonly string[]`, matched against the Fastify route URL (`req.routeOptions.url`): `/api/shell/unread`, `/api/shell/claim`, `/api/push/key`, `/api/push/subscriptions`, `/api/push/subscriptions/:id`, `/api/push/test`, `/api/push/dismissable`, `/api/inbox/:id/read`, `/api/auth/sign-out`
  - `corsHook(app: FastifyInstance): void`
- Preflight: an `OPTIONS` request has no route. Match the **path** against the patterns (a small matcher in `cors.ts` turning `:id` into `[^/]+`) in an `onRequest` hook that answers 204 itself.

- [ ] **Step 1: Write the failing tests** (client origin = `https://web.runbrownie.com`, the default):
  - "an allowed app's preflight to a contract route is answered": `OPTIONS /api/shell/unread` with `origin` and `access-control-request-method: GET` → 204. `access-control-allow-origin` equals the origin, `access-control-allow-headers` includes `authorization`, there is no `access-control-allow-credentials`, and `vary` includes `Origin`.
  - "an unknown origin's preflight gets no CORS grant" (`https://evil.example`) → no `access-control-allow-origin` header.
  - "a non-contract route gives an allowed app no CORS grant": `OPTIONS /api/agents` from the allowed origin → no `access-control-allow-origin`.
  - "a bearer call from an allowed app exposes set-auth-token": a `GET /api/push/key` with the bearer from `signUp(t.app)` and the origin → 200, and `access-control-expose-headers` includes `set-auth-token`.
  - "with client origins off, the default app gets nothing": `makeTestApp({ env: { BROWNIE_CLIENT_ORIGINS: "none" } })`, preflight → no grant.
- [ ] **Step 2: Run.** `DATABASE_URL=$DB pnpm vitest run apps/server/src/http/cors.test.ts` → FAIL.
- [ ] **Step 3: Implement.** Headers exactly as spec §4.2.
- [ ] **Step 4: Pass. Also run `apps/server/src/auth/scope.test.ts`** (the route table must not see new routes).
- [ ] **Step 5: Commit** `feat(server): CORS for the shell contract routes`.

### Task 4: frame-ancestors on HTML, and `/api/shell` + `/api/shell/unread`

**Files:**
- Modify: `apps/server/src/static.ts`. In `setHeaders` (for `index.html` and `offline.html`) and in the not-found handler's `sendFile("index.html")`, set `content-security-policy: frame-ancestors 'self' <clientOrigins…>`. `registerStatic` gains a `config` (or a `frameAncestors: string` param, computed in app.ts).
- Modify: `apps/server/src/http/served-file.ts:34`. Default CSP becomes `default-src 'none'; sandbox; frame-ancestors 'none'`. Test in `apps/server/src/http/served-file.test.ts`: "a served file can't be framed" asserts the response CSP contains `frame-ancestors 'none'`.
- Create: `apps/server/src/routes/shell.ts` (`shellRoutes`)
- Modify: `apps/server/src/auth/scope.ts` `PUBLIC_ROUTES` (+ `{ url: "/api/shell", methods: ["GET"] }`)
- Modify: `apps/server/src/app.ts` (register `shellRoutes` next to `inboxRoutes`)
- Modify: `apps/server/src/routes/inbox.ts:59` (keep it; both routes call `app.inbox.unreadCount(u)`)
- Test: `apps/server/src/static.test.ts`, `apps/server/src/routes/shell.test.ts`

**Interfaces:**
- Consumes: `isClientOrigin`, `clientOrigins` (Task 1); `shellDiscoverySchema`, `shellUnreadSchema` (Task 2); `BROWNIE_VERSION` (`version.ts`); `vapidKeys(config.secretKey).publicKey` (`push/vapid.ts`)
- Produces: `teamIdentity(app): { name: string; iconUrl: string | null; maskableIconUrl: string | null }` in `routes/shell.ts`. For this task it returns `{ name: "Brownie", iconUrl: null, maskableIconUrl: null }`; Tasks 5–6 fill it in.

- [ ] **Step 1: Write the failing tests.**
  - `static.test.ts`:
    - "index.html may be framed only by the server and allowed apps": `GET /` → `content-security-policy` equals `frame-ancestors 'self' https://web.runbrownie.com`.
    - "with client origins off, only the server may frame it" → `frame-ancestors 'self'`.
    - "the SPA fallback carries the same policy": `GET /inbox`.
    - Use the file's existing webRoot fixture.
  - `shell.test.ts`:
    - "discovery is public and answers any origin": `GET /api/shell` with `origin: https://evil.example`, no auth → 200; `access-control-allow-origin: *`; `vary` includes `Origin`; `cache-control: no-store`; the body parses with `shellDiscoverySchema`; `allowed: false`; `contract` `{version:1,min:1}`; `server.version === BROWNIE_VERSION`; `origin === t.config.publicOrigin`; `push.key` equals `GET /api/push/key`'s (signed in); `apps.origins` equals `["https://web.runbrownie.com"]`.
    - "discovery says allowed for an allowed app" (the default origin) → `allowed: true`.
    - "discovery without an Origin says not allowed".
    - "unread needs a session": without auth → 401.
    - "unread is the same number as the inbox's": seed one unread item for the user the way `routes/inbox.test.ts` does, then `GET /api/shell/unread` with the bearer equals `{ count: <inbox count> }` and has no `byAgent` key.
- [ ] **Step 2: Run.** `DATABASE_URL=$DB pnpm vitest run apps/server/src/static.test.ts apps/server/src/routes/shell.test.ts` → FAIL.
- [ ] **Step 3: Implement.**
  - `GET /api/shell` sets its own `access-control-allow-origin: *`, `vary: Origin` and `cache-control: no-store` (it isn't in `CONTRACT_CORS_ROUTES`).
  - The response schema is `shellDiscoverySchema`.
  - `/api/shell/unread` returns `{ count }` from `app.inbox.unreadCount(user)`.
- [ ] **Step 4: Pass.** Also run `apps/server/src/auth/scope.test.ts` and `apps/server/src/routes/status.test.ts`.
- [ ] **Step 5: Commit** `feat(server): shell discovery, unread, frame-ancestors`.

### Task 5: Team name

**Files:**
- Modify: `packages/shared/src/settings.ts`: `teamSettingsValuesSchema` gains `name`; `readTeamSettingsValues` reads it; `patchTeamSettingsSchema` gains `name: teamNameSchema.optional()`; `teamSettingsSchema` (the DTO) gains `name: string` (the stored value, `""` when default)
- Modify: `apps/server/src/routes/settings.ts` (`dto` returns `name`)
- Modify: `apps/server/src/routes/shell.ts` (`teamIdentity.name`)
- Test: `packages/shared/src/settings.test.ts`, `apps/server/src/routes/settings-routes.test.ts`, `apps/server/src/routes/shell.test.ts`

**Interfaces:**
- Produces (shared):
  - `TEAM_NAME_MAX = 40`
  - `DEFAULT_TEAM_NAME = "Brownie"`
  - `teamNameSchema`: a string trimmed, max 40 ("Use 40 characters or fewer."), refusing `hasUnsafeText` ("The name can't contain control or text-direction characters.")
  - `displayTeamName(stored: string): string`: `stored.trim() || "Brownie"`
- The stored value `""` means default. The PATCH accepts `""` to reset.

- [ ] **Step 1: Write the failing tests.**
  - shared:
    - "a name over 40 characters is refused with its sentence"
    - "a bidi override in the name is refused" (`"a‮b"`)
    - "a whitespace-only name reads as the default": `displayTeamName("   ") === "Brownie"`
    - "a stored non-string name reads as empty" (`readTeamSettingsValues({ name: 5 }).name === ""`)
  - route:
    - "PATCH name is saved and returned" → 200, `name: "mindmount"`
    - "an agent-visible settings change of name publishes settings_changed" (copy the pattern the file uses for other keys)
    - "PATCH name of 41 characters → 400 invalid_settings with fields.name"
  - shell: "discovery carries the saved team name, and Brownie when empty".
- [ ] **Step 2: Run.** `DATABASE_URL=$DB pnpm vitest run packages/shared/src/settings.test.ts apps/server/src/routes/settings-routes.test.ts apps/server/src/routes/shell.test.ts` → FAIL.
- [ ] **Step 3: Implement.** Also check `apps/server/src/chief-of-staff/` for a settings tool schema or description that lists the keys. If one exists, add `name` with a one-line description (the Chief of Staff may set the name, since it is not a boundary, spec §4.4).
- [ ] **Step 4: Pass. Typecheck `@brownie/shared`, `@brownie/server`, and `@brownie/web`** (the DTO gained a field the web form may need to ignore).
- [ ] **Step 5: Commit** `feat: team name setting`.

### Task 6: Team icon (storage, upload, serving)

**Files:**
- Modify: `packages/db/src/schema/team.ts` `teamSettings`: `iconPng: bytea("icon_png")`, `maskablePng: bytea("maskable_png")`, `iconHash: text("icon_hash")`, all nullable. Check whether a `bytea` custom type exists in `packages/db/src/schema/`; if not, define one with `customType<{ data: Buffer }>` in `team.ts`.
- Generate: `packages/db/migrations/0007_*.sql` (`pnpm db:generate`). It is generated, so don't hand-edit it.
- Modify: `apps/server/src/settings/team-settings.ts`. `TeamSettings.load` and `update` select **only** `id, settings, updatedAt, updatedBy, iconHash` (explicit column lists; never `select()` of the whole row). `Current` gains `iconHash: string | null`. New methods `setIcon(icon: Buffer, maskable: Buffer, principalId, actor)` and `clearIcon(principalId, actor)` set the bytes and the hash, swap `current`, call listeners and emit `settings_changed` like `update`.
- Create: `apps/server/src/settings/png.ts`: `pngSize(buf: Buffer): { width: number; height: number } | null`. It checks the 8-byte signature `89 50 4E 47 0D 0A 1A 0A`, then the first chunk type `IHDR` at bytes 12–15, then reads width and height as big-endian u32 at 16 and 20.
- Create: `apps/server/src/routes/team-icon.ts` (`teamIconRoutes`)
- Modify: `apps/server/src/auth/scope.ts` `PUBLIC_ROUTES` (+ `/api/team/icon.png` GET, `/api/team/icon/:file` GET, `/api/team/maskable/:file` GET)
- Modify: `apps/server/src/routes/shell.ts` (`teamIdentity` icon URLs: `${publicOrigin}/api/team/icon/${hash}.png`, the same for maskable, or `null`)
- Test: `apps/server/src/settings/png.test.ts`, `apps/server/src/routes/team-icon.test.ts`

**Interfaces:**
- `PUT /api/team/icon` (session): body `{ icon: string (base64), maskable: string (base64) }` → 200 `{ iconHash: string }`. The hash is the first 16 hex characters of `sha256(icon ‖ maskable)`.
- `DELETE /api/team/icon` (session) → 204.
- `GET /api/team/icon/:hash.png`, `GET /api/team/maskable/:hash.png` (public): 200 with `content-type: image/png`, `cache-control: public, max-age=31536000, immutable`, `x-content-type-options: nosniff` and `content-security-policy: default-src 'none'`. A stale or unknown hash gets 404.
- `GET /api/team/icon.png` (public): with a custom icon, 200 with the PNG, `cache-control: no-cache` and `etag: "<hash>"` (304 when `if-none-match` matches). With none, 302 to `/icons/favicon-48.png`.

- [ ] **Step 1: Write the failing tests.**
  - `png.test.ts`:
    - "reads a PNG's size from its header": build a minimal buffer with signature + IHDR (width 256, height 256) → `{256,256}`.
    - "a JPEG is not a PNG" (`FF D8 FF …`) → `null`.
    - "a truncated header is not a PNG" (12 bytes) → `null`.
  - `team-icon.test.ts`:
    - "an uploaded icon is served at its hash URL with immutable caching": PUT valid buffers (generate them in the test with the same minimal-PNG builder, padded to the right size), then GET the hash URL → 200, the same bytes, and the headers above.
    - `test.each` for "a bad upload is refused and the old icon kept": a JPEG; a 257×256 icon; a 512×511 maskable; an icon over 262,144 bytes. Each → 400 `invalid_icon` with the sentence, and then `GET /api/team/icon.png` still returns the previous hash's ETag.
    - "the upload needs a session" → 401 without one.
    - "the settings read never carries icon bytes": after a PUT, `GET /api/settings/team`'s raw body is under 2,000 bytes.
    - "a reset returns the favicon to the default": DELETE → 204, then `GET /api/team/icon.png` → 302 to `/icons/favicon-48.png`.
    - "an old hash URL is gone after a new upload" → 404.
  - shell: "discovery points at the icon's hash URLs".
- [ ] **Step 2: Generate the migration**: `DATABASE_URL=$DB pnpm db:generate`. Expected: one new `0007_*.sql` adding three columns.
- [ ] **Step 3: Run the tests.** `DATABASE_URL=$DB pnpm vitest run apps/server/src/settings/png.test.ts apps/server/src/routes/team-icon.test.ts apps/server/src/routes/shell.test.ts` → FAIL.
- [ ] **Step 4: Implement.** Body limit for the PUT route: `bodyLimit: 1_048_576` (base64 of 2×256 KB plus slack).
- [ ] **Step 5: Pass. Run `apps/server/src/settings/team-settings.test.ts` and `apps/server/src/settings/settings-live.app.test.ts`** (the column lists).
- [ ] **Step 6: Commit** `feat(server): team icon upload and serving`.

### Task 7: Manifest route, favicon, static `index.html`

**Files:**
- Delete: `apps/web/public/manifest.webmanifest` (a static file route would collide with the new route)
- Create: `apps/server/src/routes/manifest.ts` (`manifestRoutes`): `GET /manifest.webmanifest`, public (add it to `PUBLIC_ROUTES`)
- Modify: `apps/web/index.html`:
  - favicon links become one `<link rel="icon" type="image/png" href="/api/team/icon.png" />`
  - keep `/favicon.svg` as a fallback only if the default must be the SVG mark (decide by reading it, then state your choice in the PR)
- Test: `apps/server/src/routes/manifest.test.ts`

**Interfaces:**
- The manifest body is today's JSON (copy the deleted file's fields verbatim), with `name` and `short_name` = `displayTeamName(name)`. Icons: with a custom icon, `[{ src: iconHashUrl(path only), sizes: "256x256", type: "image/png", purpose: "any" }, { src: maskableHashUrl, sizes: "512x512", type: "image/png", purpose: "maskable" }]` plus today's monochrome entry. Otherwise today's icons. Headers: `content-type: application/manifest+json` and `cache-control: no-cache`.

- [ ] **Step 1: Write the failing tests.**
  - "the installed app is named for the team": set the name, then GET → `name` and `short_name` are `"mindmount"`.
  - "with the defaults the manifest is Brownie's" → `name: "Brownie"`, and the icons include `/icons/icon-maskable-512.png`.
  - "a custom icon becomes the installed icon": the maskable entry `src` matches `/api/team/maskable/<hash>.png`.
- [ ] **Step 2: Run** `DATABASE_URL=$DB pnpm vitest run apps/server/src/routes/manifest.test.ts` → FAIL.
- [ ] **Step 3: Implement.** Also run `apps/server/src/static.test.ts` (nothing else may still reference the deleted file; `grep -rn manifest.webmanifest apps/` for docs or tests).
- [ ] **Step 4: Pass. Commit** `feat: team-named manifest and favicon`.

### Task 8: Bearer session renewal

**Files:**
- Test: `apps/server/src/auth/auth.test.ts` (add one test)

- [ ] **Step 1: Write the test.** "a bearer session used past its renewal point stays signed in and its row is extended":
  - Sign up and take `token`.
  - Move the session row's `updated_at` back by more than better-auth's `updateAge`, and set `expires_at` to 1 hour from now (with direct SQL through `t.sql`).
  - `GET /api/me` with `Authorization: Bearer` → 200, and the row's `expires_at` is now more than 6 days away.
- [ ] **Step 2: Run** `DATABASE_URL=$DB pnpm vitest run apps/server/src/auth/auth.test.ts`. If it fails, the bearer path doesn't renew: fix it in `auth/require-user.ts` (renewal must not depend on the cookie) and keep the test.
- [ ] **Step 3: Commit** `test(server): bearer sessions renew`.

**PR1a done:**
- scoped typecheck of server and shared; `pnpm biome check` on the touched files
- push `spec/workspaces`
- update PR #434's body (What / Why / Approach / Changes for the server half; keep the spec links; say "embedded mode lands in the stacked PR1b; framing works in no browser until PR2, because the session cookie is SameSite=Lax and isn't sent in a cross-site frame")
- mark it ready only when the tech lead says so

---

# PR1b: web (branch `feat/workspaces-embedded`, stacked on `spec/workspaces`)

Create it from the PR1a tip: `git worktree add <repo>/.worktrees/<you>-embedded -b feat/workspaces-embedded spec/workspaces`.

### Task 9: Team identity in the web app (title, auth pages)

**Files:**
- Create: `apps/web/src/lib/team-identity.ts`:
  - `teamIdentityQueryOptions`: `GET /api/shell` parsed by `shellDiscoverySchema`, `staleTime: 60_000`, refetched when `settings_changed` arrives (see how `teamSettingsQueryOptions` is invalidated in `features/settings/api.ts` and use the same event)
  - `useTeamIdentity(): { name: string; iconUrl: string | null; isDefault: boolean }`
  - `documentTitleOf(page: string, team: string): string`, which gives `${page} · ${team}`
- Create: `apps/web/src/lib/use-document-title.ts`: `useDocumentTitle(page: string)`. It sets `document.title`. When embedded (Task 11), it also sends `title`.
- Modify: `components/page-header.tsx:44`, `components/route-states.tsx:27`, `components/auth-card.tsx:22` and `features/onboarding/onboarding-frame.tsx:38` to use `useDocumentTitle`.
- Modify: `components/auth-card.tsx`: in place of the `Wordmark`, the team's icon (40px) and name when not the defaults (design §8, §13.6). The title becomes "Sign in to mindmount" only where the auth page's title is today's "Sign in" (check `routes/sign-in.tsx` for the copy).
- Modify: `apps/web/src/main.tsx` (or the root route): on load, set the `apple-mobile-web-app-title` meta content to the team name
- Test: `apps/web/src/components/auth-card.test.tsx` (create, or extend an existing one)

- [ ] **Step 1: Write the failing tests.**
  - "the sign-in page shows the team's name and icon when set": mock `/api/shell` with `name: "mindmount"` and an `iconUrl` → `getByRole("img", { name: "mindmount" })`, and the heading text includes "mindmount".
  - "with the defaults the sign-in page shows the Brownie wordmark": the wordmark's accessible name as today.
  - "the tab title carries the team name" → `document.title === "Inbox · mindmount"` after rendering a page header titled "Inbox".
- [ ] **Step 2: Run** `DATABASE_URL=$DB pnpm vitest run apps/web/src/components/auth-card.test.tsx` → FAIL.
- [ ] **Step 3: Implement.** One query, read by the components; no prop drilling.
- [ ] **Step 4: Pass. Commit** `feat(web): the team's name and icon in titles and auth pages`.

### Task 10: Settings → Team: Workspace group (name, icon crop) and read-only Apps group

**Files:**
- Create: `apps/web/src/features/settings/team-identity-group.tsx`: the Workspace group, as a compound of `TeamNameField` and `TeamIconField` sharing the page form's dirty state through the existing `SaveBar` pattern in `team-section.tsx` (read it first; follow its `useFieldErrors` and `useOutcome` use)
- Create: `apps/web/src/features/settings/icon-crop.tsx`: `IconCrop({ file, onUse, onCancel })`. It shows a 192px square viewport with the image drawn behind it, pointer drag to move, a zoom `<input type="range">` (min = cover scale, max = 4× cover), and **Use this image** / **Cancel**.
- Create: `apps/web/src/features/settings/icon-render.ts`:
  - `renderIcon(img: CanvasImageSource, crop: {x,y,size}): Promise<Blob>` → 256×256 PNG
  - `renderMaskable(img, crop): Promise<Blob>` → 512×512 PNG: a Fudge fill (read the token value from the stylesheet the app already has, `--brand-fudge` or the DESIGN.md token, never a new literal) with the crop scaled to 80% (410px), centred
  - `readImageFile(file: File): Promise<HTMLImageElement>`, refusing over 2 MB or a type other than `image/png`, `image/jpeg`, `image/webp`, with "Use a PNG, JPG or WebP under 2 MB.", and under 256×256 with "Use an image at least 256 × 256."
- Create: `apps/web/src/features/settings/apps-group.tsx`: read-only, from `useTeamIdentity`'s discovery (`apps.origins`). It shows "Allow the Brownie app: On/Off" (On when `apps.origins` includes `https://web.runbrownie.com`), the other addresses as a list, and the note "Set in this server's configuration."
- Modify: `apps/web/src/features/settings/team-section.tsx`: the Workspace group first, then the existing fields, then Apps. On Save, an icon change is sent first (`PUT`/`DELETE /api/team/icon`), then the PATCH with `name`.
- Modify: `apps/web/src/features/settings/api.ts`: `putTeamIcon(icon: Blob, maskable: Blob)` (base64 body) and `deleteTeamIcon()`
- Test: `apps/web/src/features/settings/team-section.test.tsx`, `apps/web/src/features/settings/icon-render.test.ts`

Copy (design §9.1, §11):
- "Workspace", "Name", "Shown in the Brownie app, in notifications and in this server's tab title. Leave empty for "Brownie"."
- the counter "24 / 40", shown from 32 characters and an error past 40, without blocking typing
- "Icon", "Upload image", "Reset to default" (only when custom), "Square, at least 256 × 256. PNG, JPG or WebP.", "Brownie mark (default)"
- "Apps", "Allow the Brownie app", "Lets web.runbrownie.com hold this server as a workspace.", "Other app addresses", "Set in this server's configuration."

- [ ] **Step 1: Write the failing tests.**
  - "a renamed team is saved by the save bar": type `mindmount` → the save bar appears → Save → the PATCH body has `name: "mindmount"`.
  - "a name over 40 characters shows the error and isn't sent": 41 characters → Save → `role="alert"` text "Use 40 characters or fewer." and no PATCH.
  - "an image that is too small is refused before cropping": a 100×100 file → "Use an image at least 256 × 256."
  - "a reset sends DELETE before the PATCH": a custom icon → Reset → Save → request order `DELETE /api/team/icon` then PATCH.
  - "the Apps group is read only": "Allow the Brownie app" shows "On", there is no `role="switch"`, and the note text is present.
  - `icon-render.test.ts`: "the icon is a 256 px PNG and the maskable a 512 px PNG". Use jsdom's canvas mock if the repo has one (`grep -rn "canvas" apps/web/src/test-setup.ts`). If not, test only `readImageFile`'s refusals, and name the canvas output as a browser check in the PR.
- [ ] **Step 2: Run** `DATABASE_URL=$DB pnpm vitest run apps/web/src/features/settings/team-section.test.tsx apps/web/src/features/settings/icon-render.test.ts` → FAIL.
- [ ] **Step 3: Implement.** Keep `team-section.tsx` the owner of the form state. The new groups get values and setters from it, and add no boolean-prop variants.
- [ ] **Step 4: Pass. Typecheck `@brownie/web`. Commit** `feat(web): team name and icon in Settings → Team`.
- [ ] **Step 5: Browser check.** Run the server on `PORT=<PORT>` with your own `BROWNIE_HOME` and DB, and Vite on a free port. Upload a JPEG, crop and Save. Screenshot the group to /tmp, then attach it to the PR (hard rule 9).

### Task 11: `lib/embedded.ts`: state, bus and checks

**Files:**
- Create: `apps/web/src/lib/embedded.ts`
- Test: `apps/web/src/lib/embedded.test.ts`

**Interfaces (produces):**
- `EMBED_STORAGE_KEY = "bwn-embed"` (sessionStorage: `{ shellOrigin: string, v: number }`)
- `readEmbedCandidate(loc: Location, storage: Storage, framed: boolean, ancestorOrigins?: DOMStringList): { shellOrigin: string; v: number } | null`:
  - `framed` is `window.parent !== window`
  - reads `embed` and `v` from the URL first (and stores them), else from storage
  - `null` when not framed, when `embed` isn't a valid origin, or when `ancestorOrigins?.[0]` exists and differs
- `startEmbedded(c: { shellOrigin: string; v: number }, discovery: ShellDiscovery, win: Window): EmbeddedController | null`:
  - `null` unless `discovery.apps.origins.includes(c.shellOrigin)` and `discovery.contract.min ≤ c.v ≤ discovery.contract.version`
  - otherwise it posts `ready` (`targetOrigin: c.shellOrigin`) and listens
- `EmbeddedController`:
  - `send(msg: FrameToShell): void`, always `win.parent.postMessage(envelopeOf(v, msg), shellOrigin)`
  - `on(type, handler): () => void`, for shell→frame messages
  - `state(): ShellState | null`, null until the first valid `shell-state`
  - `subscribe(fn): () => void`
  - The receive check is `event.origin === shellOrigin && event.source === win.parent`, then `parseEnvelope(event.data, shellToFrameSchema, v)`
- `embeddedState(): ShellState | null` and `subscribeEmbedded(fn: () => void): () => void`: the non-React reads of the module's controller (used by `visibility-report` and `service-worker`)
- `useEmbedded(): ShellState | null`: `useSyncExternalStore` over the module's controller (null = not embedded, and the UI behaves exactly as in its own tab)
- `useEmbeddedSend(): ((msg: FrameToShell) => void) | null`
- `stripEmbedParams(url: string): string`

- [ ] **Step 1: Write the failing tests** (fake `win` with a `parent` stub recording `postMessage(data, targetOrigin)`, dispatching `MessageEvent`s):
  - "not framed → not embedded, nothing posted".
  - "an embed origin the server doesn't allow → nothing posted, not embedded" (spec T3's crossing test, framed).
  - `postTokenToOpener(token, embed)` (spec §7.3, review finding A): posts `signed-in {token}` to `window.opener` with `targetOrigin = embed` **only** when `embed` passes the same allowed-origin check as the frame (one function, shared with the embed check). No popup provider uses it yet; any future one must. Tests: "a popup whose embed isn't an allowed origin posts nothing" (spec T3's crossing test, popup) and "a popup with an allowed embed posts signed-in to exactly that origin" (a fake `window.opener` records `postMessage` calls and their `targetOrigin`).
  - "an allowed embed origin posts ready to exactly that origin": `targetOrigin === "https://web.runbrownie.com"`, and `data` is `{brownie:"shell",v:1,type:"ready",contract}`.
  - "storage that throws doesn't break embedded mode": a fake `sessionStorage`/`localStorage` whose methods throw (the legacy third-party-cookie block, measured) → still embedded via the URL's `embed`, and the token is kept in memory.
  - "ancestorOrigins that disagree with embed → not embedded".
  - "a version outside the server's range → not embedded".
  - "embedded only after a valid shell-state": `state()` is null after `ready`, then non-null after a `shell-state` event.
  - "a shell-state from the right origin but another window is dropped" (`source` is not `parent`).
  - "a shell-state from another origin is dropped".
  - "after a reload the stored candidate is used" (no URL params, storage set).
  - "stripEmbedParams removes embed and v and keeps the rest".
- [ ] **Step 2: Run** `DATABASE_URL=$DB pnpm vitest run apps/web/src/lib/embedded.test.ts` → FAIL.
- [ ] **Step 3: Implement.** The module keeps one controller; `main.tsx` calls `bootEmbedded()` (Task 12).
- [ ] **Step 4: Pass. Commit** `feat(web): embedded mode core`.

### Task 12: Booting embedded mode, and what the frame reports

**Files:**
- Modify: `apps/web/src/main.tsx`: `bootEmbedded()` before render. It reads the candidate, fetches discovery (Task 9's query client: `queryClient.fetchQuery(teamIdentityQueryOptions)`), and calls `startEmbedded`. The app renders without waiting for it, **but a candidate's first session check (`GET /api/me`, the `_app` guard) waits for the first `shell-state`, or 3 s, so a `token` the shell sent first is used, and no signed-out page flashes** (spec §7.1, measured first-paint race). After the timeout it boots as in its own tab.
- Modify: `apps/web/src/lib/service-worker.ts`: `registerServiceWorker()` returns early when `readEmbedCandidate(...)` is non-null (no worker and no offline page in a frame)
- Modify: `apps/web/src/lib/visibility-report.ts`:
  - `reportVisibility(conn, view, isVisible = defaultVisible, subscribeVisible?)`
  - `defaultVisible = () => document.visibilityState === "visible"`
  - `routes/_app.tsx:236` passes `() => document.visibilityState === "visible" && (embeddedState()?.visible ?? true)` and `subscribeEmbedded`
- Modify: `apps/web/src/routes/_app.tsx` (or `router.tsx`): on every location change, send `route {path: stripEmbedParams(pathname+search+hash)}`. On `useUnreadCount` data change, send `unread {count}`. On a `navigate` message, `router.navigate({ to: sameOriginPath(path) })` (`sameOriginPath` from `lib/service-worker.ts`).
- Modify: sign-in, sign-up and sign-out:
  - `routes/sign-in.tsx:60` and `routes/sign-up.tsx:129`: when embedded, take `set-auth-token` from the response (better-auth client `fetchOptions.onSuccess: (ctx) => ctx.response.headers.get("set-auth-token")`) and send `signed-in {token}`
  - `app-sidebar.tsx` `signOut()`: when embedded, send `signed-out` after the server call
  - on a `sign-out` message: run the same `signOut()`
  - after the held session check: success → `signed-in {token}` (idempotent), failure → `signed-out` (spec §5.4)
- Test: `apps/web/src/lib/visibility-report.test.ts`, `apps/web/src/routes/sign-in.test.tsx` (create, or extend the closest existing auth test)

- [ ] **Step 1: Write the failing tests.**
  - "a frame the shell hides reports not visible, even when the document is visible": `isVisible` returns false, and the socket send records `visible: false`.
  - "a shell visibility change re-reports at once": fire the subscribe callback → a second send.
  - "a candidate doesn't check its session before the handshake": with a parent stub that answers `ready` with `token` then `shell-state`, the first `/api/me` request carries `Authorization: Bearer <that token>`, and no sign-in page renders before it.
  - "a candidate that never hears from the shell boots as in its own tab after 3 s" (fake timers).
  - "an embedded sign-in hands the token to the shell": mock the sign-in response with `set-auth-token: tok` → the parent stub got `signed-in {token:"tok"}` with the shell origin.
  - "a sign-in in its own tab posts nothing".
- [ ] **Step 2: Run** `DATABASE_URL=$DB pnpm vitest run apps/web/src/lib/visibility-report.test.ts apps/web/src/routes/sign-in.test.tsx` → FAIL.
- [ ] **Step 3: Implement. Step 4: Pass. Commit** `feat(web): the frame tells the shell its route, unread, title and sign-in`.

### Task 13: Embedded UI changes (design §8)

**Files:**
- Modify: `apps/web/src/features/inbox/inbox-list.tsx:250,281`: no `InstallStrip`/`NotifyStrip` when `useEmbedded()` is non-null
- Modify: `apps/web/src/components/app-sidebar.tsx`:
  - user menu: no Install app (line ~415), no Theme group (~379) when embedded
  - Notifications (~401): when embedded, `onSelect` sends `open-notifications`, and its trailing label comes from `shellState.notifications` mapped to On/Off/Blocked/Install first (an empty label for `unsupported`)
  - header (~187): when embedded, `TeamRow` replaces the `Wordmark`
- Create: `apps/web/src/components/team-row.tsx`: `TeamRow()`, the icon (28px) and name (`useTeamIdentity`). On a phone (`useIsMobile` or the sidebar's own mobile flag) it is a button with `ChevronsUpDown` and a muted `othersUnread` before it when > 0, sending `open-switcher`, with the accessible name "Switch workspace". On desktop it's a plain row.
- Modify: `apps/web/src/components/page-header.tsx:59`: the `SidebarTrigger` gets a 6px `ink` dot when embedded and `othersUnread > 0`, with `aria-label` "Open navigation, other workspaces have unread" (check the trigger's current label and extend it)
- Modify: `apps/web/src/lib/theme.ts`: `applyResolvedTheme(theme: ResolvedTheme)`, which applies without storing. Embedded mode calls it on every `shell-state`.
- Insets:
  - In `apps/web/src/styles.css`, add `:root { --safe-top: env(safe-area-inset-top); --safe-right: …; --safe-bottom: …; --safe-left: … }` and replace every `env(safe-area-inset-*)` with `var(--safe-*)`. Those are the 23 uses in `styles.css`, `features/skills/page/skill-page.tsx`, `features/session/composer.tsx`, `features/onboarding/onboarding-frame.tsx`, `features/session/agent-details.tsx`, `features/session/background-tasks.tsx`, `features/inbox/narrow-item.tsx`, `features/chat/chat-composer.tsx`, `features/files/file-browser.tsx` and `components/route-states.tsx`; list them again with `grep -rn "safe-area-inset" apps/web/src`.
  - Embedded mode sets the four properties on `document.documentElement.style` from `shellState.insets` (px).
- Links:
  - Create `apps/web/src/lib/in-app-path.ts`: `inAppPath(href: string, origin = location.origin): string | null`, the path+search+hash when `new URL(href).origin === origin` and the path isn't under `/api/`, else null.
  - Use it in `components/markdown/markdown.tsx:131` (an absolute link to this server renders as a router `Link`, not `target="_blank"`) and in `features/tasks/link-list.tsx:44`. It applies in every mode, one path (CPO ruling: the old new-tab behaviour wasn't a product decision).
- Modify: `apps/web/src/features/shortcuts/shortcuts-sheet.tsx`: a row "Switch workspace · ⌘1–9" when `shellState?.shortcuts`
- Modify: `apps/web/src/features/shortcuts/global-shortcuts.tsx`: when `shellState?.shortcuts`, ⌘/Ctrl+1–9 send `key {key}` and `preventDefault`. It never touches ⌘K.
- Test: `apps/web/src/components/app-sidebar.test.tsx` (create, or extend), `apps/web/src/lib/in-app-path.test.ts`, `apps/web/src/features/shortcuts/global-shortcuts.test.tsx` (create, or extend)

Use a test helper `renderEmbedded(ui, shellState)` (in `apps/web/src/test/`) that sets the module controller's state, so every test renders both modes the same way.

- [ ] **Step 1: Write the failing tests.**
  - "embedded, the user menu has no Install app or Theme, and Notifications opens the app's sheet": open the menu → no menuitem "Install app", no "Theme" group; click "Notifications" → the parent got `open-notifications`.
  - "in its own tab the user menu is unchanged": both items present.
  - "the Notifications item shows the app's state" (`notifications: "blocked"` → "Blocked").
  - "the phone team row opens the switcher and shows others' unread": `othersUnread: 3` → button "Switch workspace" contains "3" → click → `open-switcher`.
  - "embedded, the inbox shows no install or notify strip".
  - "⌘2 is forwarded only when the app owns the shortcuts": `shortcuts: true` → `key {key:"2"}`; `false` → nothing; ⌘K never forwarded.
  - `in-app-path.test.ts` uses `test.each`: same origin `/tasks/T-1?x=1#c` → the path; another origin → null; `/api/files/...` → null; `javascript:` → null.
  - "a markdown link to this server opens in the app": no `target` attribute, and `href` is the path.
- [ ] **Step 2: Run** `DATABASE_URL=$DB pnpm vitest run apps/web/src/components/app-sidebar.test.tsx apps/web/src/lib/in-app-path.test.ts apps/web/src/features/shortcuts/global-shortcuts.test.tsx` plus the markdown test file (`apps/web/src/components/markdown/markdown.test.tsx` if it exists) → FAIL.
- [ ] **Step 3: Implement.** Components read `useEmbedded()`; no new boolean props threaded through layouts.
- [ ] **Step 4: Pass. Also run** `apps/web/src/features/inbox/` tests and `apps/web/src/styles.test.ts` (the CSS variable swap).
- [ ] **Step 5: Commit** `feat(web): embedded mode UI (design §8)`.

### Task 14: A browser check of embedded mode (no shell yet)

**Files:**
- Create: `/tmp/<you>/embed-host.html` (scratch, not committed): a page on another port that frames `http://localhost:<PORT>/?embed=http://localhost:<HOSTPORT>&v=1` and answers `ready` with a `shell-state`.

- [ ] **Step 1: Run the server** with `BROWNIE_CLIENT_ORIGINS=http://localhost:<HOSTPORT>` (allowed outside production, Task 1), `PORT=<PORT>`, your own `BROWNIE_HOME` and `DATABASE_URL=$DB`. Serve the host page with `python3 -m http.server <HOSTPORT> -d /tmp/<you>`. Record both pids in `/tmp/<you>/pids`.
- [ ] **Step 2: In Chromium (Playwright),** with a first-party sign-in in another tab first: the frame shows the team row, no strips, no Theme; ⌘2 posts `key`; the host page logs `route` and `title` on navigation. Note: on localhost both ports are same-site, so the Lax cookie is sent. Real cross-site framing needs PR2, so say so in the PR.
- [ ] **Step 3: Screenshot** to `/tmp/<you>/embedded.png` and attach it to the PR. Stop the processes by the pids in your pid file.

### Task 15: PR1b

- [ ] Scoped typecheck (`@brownie/web`, `@brownie/shared`) and `pnpm biome check` on the touched files. Push `feat/workspaces-embedded`.
- [ ] Open a **draft** PR with base `spec/workspaces`, titled `feat(web): embedded mode, team name and icon in Settings (T-20 PR1b)`, filled from the PR template:
  - link the spec and PR #434
  - Approach bullets: `lib/embedded.ts` as the one owner; embedded only after a valid `shell-state`; in-app same-server links in every mode (CPO); insets through CSS variables
  - say that cross-site framing works only after PR2
- [ ] Report to the tech lead: the PR URL, the changed line count, the screenshots.

## Self-review notes

- **Spec coverage:**
  - §4.1 Task 1
  - §4.2 Task 3
  - §4.3 Task 4
  - §4.4: name Task 5, icon Task 6, manifest and favicon Task 7, title Task 9
  - §4.5: renewal Task 8; token handoff Task 12
  - §5.1, §5.2, §5.4 shapes: Task 2
  - §5.2 routes: Task 4
  - §7.1: Tasks 11–12
  - §7.2: Tasks 12–13
  - §7.3, sign-in in the frame: Task 12
  - Not in PR1:
    - §5.3 codes/claim and §7.4 Open in the Brownie app (PR3)
    - §4.6 the cookie (PR2)
    - `token` handling in the frame (PR2)
    - popups (PR3 shell side)
    - push (PR4)

## Deferred from PR1a (for PR1b and later)

- Contract nits (additive-safe, tighten before v1 ships): `contractRangeSchema` doesn't require `min <= version`; `envelopeOf` returns bare `object` (a typed return helps PR1b/PR3).
- `push/sender.ts` `PushPayload`/`DismissPayload` are not tied to the contract's push schemas (the contract test uses a hand-copied literal); PR4a owns the payload, so make the server types alias the contract types there.
- better-auth's HTML error page (`GET /api/auth/error`) has no `frame-ancestors` (pre-existing, harmless); the tech lead placed it in PR1b's first task.
- The Chief of Staff parity test (`org-tools.parity.db.test.ts`) has no `name` case.
- Icon `PUT` with an oversized or malformed body answers the global 413/400/415, not `invalid_icon`; a no-op icon reset or identical re-upload still emits `settings_changed`.
- PR3: discovery has no preflight grant, so the shell's `/api/shell` fetch must stay a simple GET (no custom headers or content type); `/api/shell/claim` must be added to `PUBLIC_ROUTES` (it is already in the CORS list).
- Frame-opened popup (spec §7.3): the popup posts to the server's own origin (same-origin, outside the contract, no boundary). It is built with the first popup provider; PR1b ships only `postTokenToOpener` for the shell-opened path.
