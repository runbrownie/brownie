---
type: Spec
title: "Workspaces: one Brownie app framing many servers, and the shell contract"
description: "T-20. The Brownie app (the shell) at web.runbrownie.com holds several Brownie servers as workspaces, each its own web UI in a frame. This spec covers the server changes (allowed client origins, CORS, frame-ancestors, team name and icon, embedded mode, the cookie in the frame), the versioned shell contract v1 (HTTP, postMessage, push), the shell app, push per workspace, hosting and release, the threat model and the PR stack."
tags: [spec, workspaces, shell, contract, pwa, push, security, T-20]
---

# Workspaces: one Brownie app framing many servers (T-20)

Status: draft for review. Author: the T-20 tech lead. The UI is the approved design, `docs/designs/workspaces-shell.md` (the designer's proposal, approved by the CPO on 2026-12-16 with the CPO's rulings at its top, which win). This spec doesn't repeat the design. It says what the code does and specifies the contract the design relies on. Prior work: the T-19 spike, `docs/spikes/2026-12-15-client-app.md` on branch `spike/client-app` ("T-19").

Decisions are tagged with who made them: **Or** (the brief Or confirmed), **CPO** (product rulings and the approved design), **P** (the owner-proxy answering as Or, with certainty 1 to 5), **TL** (mine). The full log with the alternatives is in the decision issue.

The automated frame check (a separate T-20 job; findings `docs/spikes/2026-12-16-workspaces-frame.md` on branch `spike/workspaces-frame`) decided the cookie in the frame (§4.6), the sandbox flags (§8.3), history mirroring (§5.5), the boot handshake (§7.1) and the live-frame cap (§8.4). It ran Chromium and WebKitGTK. Not run: Android, a real Safari or iPhone (Or's device steps are in the findings), the Inbox inside a WebKit frame (WebKitGTK hangs on the Inbox even top-level), and safe-area insets in a frame (§7.2).

## 1. Intent

Or wants to run several Brownie servers (mindmount next to the Brownie team's own) the way people run Slack workspaces: one app, signed in to each, each isolated. A **workspace is a Brownie server**; servers stay single-team (no team id anywhere), accounts are per server, and each server signs people in with whatever it supports (**Or**).

**The approach (Or, from the brief).** The app is a small **shell** whose workspaces are each **that server's own web UI in a frame** (embedded mode). Alternatives considered:

| Approach | Trade-off | Verdict |
|---|---|---|
| **Frames: each server's own UI framed by the shell** | The UI always matches its server's version; each workspace keeps its own origin, so a bad server can't read another's token; it's what the Mattermost and Rocket.Chat desktop apps do. Costs: third-party cookie limits in the frame (§6), a postMessage contract, frame checks in two engines. | **Chosen (Or).** |
| The shell loads versioned release builds of the web app per workspace (T-19's plan, proven in the spike) | One origin runs every server's code, so one bad server (or one XSS) reads every workspace's token. The shell must host every release build, and server/UI version skew must be managed. | Rejected (Or). It is the fallback only if frames fail the check. |
| Native or desktop apps | A new platform per OS, and out of scope. | Rejected (Or). |

## 2. Goals, non-goals, anti-goals

**Goals.**
- One installable app (PWA) at `web.runbrownie.com` holding many servers, with the design's rail, switcher, states, notifications and Add a server.
- Every server keeps its own UI at its own address, unchanged except for embedded mode, the team name and icon, and Open in the Brownie app.
- A **versioned shell contract** (§5) that lets a newer shell work with an older server and the reverse within the support window. It is the only part of the product held compatible.
- Push per workspace, delivered by each server straight to the shell's per-workspace service worker.

**Non-goals (Or, CPO).** The cloud's central account (OIDC); the CLI holding several servers; http and local-network servers (https only); native apps; the push relay (built only if Or's real-iPhone check fails); a second server on one machine; a server under a path prefix (one workspace per origin, **P**, A10); workspace folders, drag to reorder, a unified inbox, per-workspace themes, mute durations (design §15).

**Anti-goals: these make it a failure even if it works.**
- Any server, or any page, can obtain another server's token, or a token for a server it frames.
- A security boundary loosened to make something work. On a trust boundary we fail closed and escalate (**P**, A20).
- The server's own UI behaves differently when merely framed by something that isn't an allowed app.
- Branchy dual paths for the same job (AGENTS.md): one cookie mechanism, one URL builder, one owner for each rule.

## 3. Constraints

- Pre-release: no backward compatibility or migrations, **except the shell contract** (§5.6).
- https only. Mixed content forbids http servers, and the add checks refuse local and private addresses (design §4.2).
- Safari partitions or blocks third-party storage and cookies: inside the frame the server is a third party.
- Push: iOS forbids silently dropped pushes, so mute removes the subscription (design §7.3). The push service doesn't enforce VAPID binding (T-19), so the boundary is that each server only ever holds its own subscription.
- Anything public (DNS, Cloudflare Pages, deploys, real credentials) goes through Or. The Pages deploy is the stack's last PR, where Or adds the secret.

## 4. The server

### 4.1 Allowed client origins (P, A1, 5/5; CPO ruling)

- `BROWNIE_CLIENT_ORIGINS`, read once in `config.ts` into `config.clientOrigins: string[]`. Unset: `["https://web.runbrownie.com"]`. `none`: `[]`. Otherwise a comma list. Each entry must parse as an `https:` URL with no path, query or credentials, and is stored as `new URL(x).origin`. Anything else is a `ConfigError` at boot. Exception: outside production, `http://localhost:<port>` is accepted, for local shell development. The shell's dev build (`import.meta.env.DEV`, removed from production builds at compile time) likewise lets the add checks accept `http://localhost:<port>`, and Vite's dev server sends the §8.7 CSP with `http://localhost:*` added to `frame-src` and `connect-src`, and (for React Refresh) `'unsafe-inline'` scripts without Trusted Types. The CSP test asserts the production headers only. Browser tests of the frame (Playwright, like the check) run the shell's dev server against a local server (**TL**).
- It is an **operator setting**, never a team setting: the Chief of Staff agent can change team settings, so a prompt-injected agent could otherwise widen a security boundary (**P**). Settings → Team shows an **Apps** group read-only: "Allow the Brownie app: On/Off", the other addresses, and "Set in this server's configuration." (**CPO** ruling). The UI reads it from `/api/shell` (`apps`, §5.2).
- One owner, `auth/origins.ts`:
  - `ownOrigins(config)`: `publicOrigin`, plus `devWebOrigin` outside production (today's `trustedOrigins`).
  - `clientOrigins(config)`: the list above.
  - `trustedOrigins(config) = ownOrigins ∪ clientOrigins`: better-auth's `trustedOrigins`.
  - `isClientOrigin(config, origin)`: used by CORS (§4.2), `frame-ancestors` (§4.3), the embed check (§7.1), `/api/shell`'s `allowed` (§5.2) and the add-code link (§5.3).
  - The WebSocket Origin check keeps `ownOrigins` only: a framed UI is on its own server's origin, and the shell never opens a socket (**TL**).
- Changing it takes effect at the next restart. A shell that is no longer allowed sees `allowed: false` on its next discovery and shows the design's Not allowed state.

### 4.2 CORS for the contract routes only (TL; T-19 hook)

A Fastify `onRequest` hook, `http/cors.ts`, registered before `authScope`:
- **Discovery** `GET /api/shell` and its HEAD: `Access-Control-Allow-Origin: *`, no credentials, and `Vary: Origin` plus `Cache-Control: no-store`, since `allowed` depends on the caller's Origin (**P**, A16).
- **The other contract routes** (§5.2: `/api/shell/unread`, `/api/shell/claim`, `/api/push/key`, `/api/push/subscriptions`, `/api/push/subscriptions/:id`, `/api/push/test`, `/api/push/dismissable`, `/api/inbox/:id/read`, `/api/auth/sign-out`): only when `isClientOrigin(Origin)`. The hook sends `Access-Control-Allow-Origin: <origin>` and `Vary: Origin`; preflight `OPTIONS` gets 204 with `Access-Control-Allow-Methods: GET, POST, DELETE`, `Access-Control-Allow-Headers: authorization, content-type` and `Access-Control-Max-Age: 600`. It also sends `Access-Control-Expose-Headers: set-auth-token`. It never sends `Allow-Credentials`: the shell sends no cookies.
- Every other route sends no CORS headers. Why: the contract's surface is exactly what the shell may call, so internal routes can't become a de facto contract. A token holder can still call anything outside a browser; this is surface control, not a security boundary.

### 4.3 frame-ancestors on every server (TL; agreed by the CTO)

Every HTML response the server sends (`index.html` and the SPA fallback; `offline.html`) gets `Content-Security-Policy: frame-ancestors 'self' <clientOrigins…>`. With client origins off, that is `'self'` only. Today nothing stops any site from framing a server: this closes that for every server, embedded or not. Served files keep their own `default-src 'none'; sandbox` (`http/served-file.ts`) and gain `frame-ancestors 'none'`, with a test. **Every route that sets its own CSP carries a `frame-ancestors`** (measured: a route's own CSP replaces the default), including the library's SVG CSP (`routes/library.ts`). Raw files open in a new window, never inside a frame, so `'none'` breaks nothing.

### 4.4 Team name and icon (Or; CPO, design §9.1; P, A4 and A18)

- **Name**: the `name` key in `team_settings.settings` (the shared `teamSettingsValuesSchema`): a trimmed string, at most 40 characters, with no control or bidi characters (`hasUnsafeText`). Empty or missing reads as the default **"Brownie"**. The default is derived, never stored. It's edited on Settings → Team (Workspace group) through the page's save bar and the existing `PATCH` path, so the Chief of Staff's settings tool can set it too. That is fine: the name is not a boundary.
- **Icon**: two PNGs made by the client's crop (design §9.1): **icon** 256×256 (favicon, tile, `any` manifest icon) and **maskable** 512×512 (the same crop on a Fudge tile, padded to the maskable safe zone).
  - Storage: two `bytea` columns and one `icon_hash text` on the `team_settings` row (no new table). `TeamSettings.load`, the settings read and the live broadcast **never select the bytea columns**; only the icon routes read them (**P**, A18).
  - Upload: `PUT /api/team/icon` (session), body `{ icon: base64, maskable: base64 }`. Each image must start with the PNG signature, have an IHDR of exactly the stated size, and be at most 256 KB. Anything else gets 400 `invalid_icon` with "This image couldn't be used." (only a buggy client or an API caller reaches it; the client's own checks carry the design's copy) No image library: the IHDR is parsed directly. `DELETE /api/team/icon` resets it to the default. The Settings save bar sends the icon change and the name patch together; the icon is a separate request, sent first.
  - Serving (public): `GET /api/team/icon/<hash>.png` and `/api/team/maskable/<hash>.png` with `Cache-Control: public, max-age=31536000, immutable`, `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'`. `GET /api/team/icon.png` is a stable URL with `no-cache` and an `ETag`, used as the favicon. With no custom icon these return the Brownie mark from the web build.
  - Default: the Brownie mark on a Fudge tile, derived, never stored.
- **Tab title, favicon, manifest** (**P**, A18, the lighter option). `index.html` stays a static file. It references `/api/team/icon.png` as the favicon and `/manifest.webmanifest`, which becomes a server route (the static `apps/web/public/manifest.webmanifest` is deleted) rendering `name`/`short_name` from the team name and the icons from the team icon (or the default Brownie icons). The app sets `document.title` from the public team name on load. Injecting into `index.html` happens only if the title flash shows up as a problem.
- Push titles: §9.3.

### 4.5 Token sign-in and session handling

- better-auth's `bearer()` plugin already returns `set-auth-token` on sign-in and accepts `Authorization: Bearer` (T-19). Nothing changes for the shell's HTTP calls.
- **One session per device for the shell and its frame** (**P**, A2, 4/5): the frame signs in, then hands the shell that session's token (`signed-in`, §5.4). Sign-out on either side ends both. Removing a workspace from the shell signs that session out (`POST /api/auth/sign-out` with the bearer), and push subscriptions already die with their session (`routes/push.ts`).
- **Session renewal with bearer** (T-19 unverified): `getUser` renews the row and sets a cookie on `reply`. For bearer callers the row extension is what matters. PR1 adds a route test that a bearer session used past its renewal point keeps working.

### 4.6 The cookie inside the frame: signed links (decided by the check; P, A3)

Inside the frame, the server's UI is same-origin with its server: the Origin and WebSocket checks pass. The 11 cookie sites T-19 listed (avatars, attachments, workspace raw files, skill raw files, both WebSockets, uploads, the service worker's fetches, the profile avatar) fail only because the session cookie is a **third-party cookie** there.

**Decision: signed links in every mode, with the bearer token in the frame (T-19's design).** The session cookie stays as today (`SameSite=Lax`).
- `auth/signed-link.ts`: HMAC-SHA256 under an HKDF subkey `signed-link` of `BROWNIE_SECRET_KEY`, over user id, session id, expiry, method class (GET/HEAD or upgrade), path and the sorted query except `sig`/`exp`. 60 s life. `getUser` falls back to a valid link when there's no cookie or bearer, and the session it names must still be live. Disabled users are refused.
- `POST /api/links` (session) `{ urls: string[] }` (at most 100, same-origin paths only) → `{ links: string[], expiresAt }`. A batch keeps an image list to one request.
- apps/web: `useSignedUrl`/`useSignedUrls` (cached until 10 s before expiry, minted on demand), wired into the 11 sites. `lib/ws.ts` takes an async URL, so each connect attempt mints a link. Uploads use `Authorization` with `withCredentials = false`. The `rawUrl` helpers become async.
- Inside the frame, apps/web holds the token in memory and sends it as `Authorization` through `apiFetch` (`credentials: "omit"`) and the better-auth client (`fetchOptions.auth`). Outside the frame the cookie is used as today. That's the one mode difference, kept to `lib/auth-transport.ts`. The **shell's registry is the token's source of truth**: the frame gets the token from the shell at every boot (§7.1). It mirrors it to its partitioned `localStorage` only as a cache, with every storage access in `try/catch`. The check showed that with the legacy "block third-party cookies" setting, frame `localStorage`/`sessionStorage` **throw**, and WebKitGTK's frame storage didn't survive a browser restart. Every link site uses signed links in **every** mode, so there is one code path for images and downloads (**P**: never embedded-only).
- Logging: the request logger redacts `sig` (`redact.ts`). Served files send `Referrer-Policy: no-referrer`. Avatars drop `immutable` in favour of `private, max-age=60`.

**Measured (the T-20 frame check, 2026-12-16, Chromium 1255 with third-party cookies blocked and Playwright WebKitGTK, with the §8.3 iframe markup).**
- Email+password sign-in in the frame, the token to the shell via postMessage (origin-checked both ways), the framed UI on the bearer, surviving a shell reload: pass in both.
- A popup provider that refuses frames: pass in both (the popup keeps `window.opener` and posts the token to the frame).
- Downloads by signed link, the file chooser, clipboard write, fullscreen and a signed `/api/ws`: pass in both. Clipboard read is denied in WebKit without a gesture permission.
- The frame can't navigate the top: confirmed.
- **Rejected: a partitioned cookie (CHIPS).**
  - Chromium sends it on `<img>`, fetch and the WebSocket, but **not on downloads from the frame**, so signed links would be needed anyway.
  - WebKit(GTK) **drops it** (sign-in 200, then 401).
  - The proxy's condition (proven in WebKit, never both mechanisms) fails, so no partitioned cookie and no `SameSite=None`.
  - The Origin CSRF check that was its precondition isn't needed: the cookie stays `Lax`.
  - Caveat: WebKitGTK isn't Safari. Or's real-device check covers Safari, and nothing here depends on Safari keeping a partitioned cookie.

Embedded mode in PR1 can't sign in inside a real cross-site frame in any browser until PR2 lands (the `Lax` cookie isn't sent from a cross-site frame). That's acceptable: nothing frames a server before the shell exists (**P**, A15).

## 5. The shell contract v1

The contract is everything the shell and a server rely on from each other: the HTTP routes in §5.2 and §5.3, the frame URL in §5.5, the postMessage messages in §5.4 and the push payloads in §9.2. All shapes live in one module, `packages/shared/src/shell-contract.ts` (Zod), imported by the server, apps/web and the shell (**P**, A9). Contract tests (§10.3) check both sides against it.

### 5.1 Versioning (P, A9, 4/5)

- The version is an integer, `SHELL_CONTRACT_VERSION = 1`. A server declares `{ version, min }`: the newest version it speaks and the oldest it still serves. A shell built for version S supports servers that speak S or S-1.
- **Within a version only additive changes are allowed**: new optional fields, new message types and new routes. Receivers ignore unknown fields and unknown message types. A breaking change takes a new version number, and the server keeps serving the previous one (`min` = S-1) for at least one release.
- The shell picks `v = min(S, server.version)` and talks that version (envelope `v`, §5.4) to that server.
  - If `server.version < max(S-1, 1)` (version 0 never existed): the "Update this server" state (design §6, "Too old").
  - If `server.min > S`: "This server needs a newer app" (design §4.2 check 7b, §6).
- Any change to `shell-contract.ts` needs a contract test and a line in the contract changelog (the module's header comment, which is the authoritative list).

### 5.2 HTTP routes

All JSON. Errors use the server's normal `{ error: { code, message } }`. "Bearer" means `Authorization: Bearer <session token>` from an allowed origin (CORS, §4.2).

| Route | Auth | Request | 200 response |
|---|---|---|---|
| `GET /api/shell` | public, any origin | none | `{ contract: { version: 1, min: 1 }, server: { version: string }, origin: string, team: { name: string, iconUrl: string \| null, maskableIconUrl: string \| null }, push: { key: string }, allowed: boolean, apps: { origins: string[] } }` |
| `GET /api/shell/unread` | bearer | none | `{ count: number }` |
| `POST /api/shell/claim` | public, allowed origins, rate-limited | `{ code: string }` | `{ token: string, user: { name: string, email: string } }` |
| `POST /api/auth/sign-out` | bearer | `{}` | better-auth's |
| `GET /api/push/key` | bearer | none | `{ publicKey: string }` (also in discovery) |
| `POST /api/push/subscriptions` | bearer | `{ endpoint, keys: { p256dh, auth }, deviceName, timeZone }` (today's `pushSubscribeBodySchema`) | 201 `{ id, endpoint, deviceName, lastNotifiedAt }` |
| `DELETE /api/push/subscriptions/:id` | bearer | none | 204 |
| `POST /api/push/test` | bearer | today's body | today's |
| `POST /api/push/dismissable` | bearer | today's body (the dismiss report the worker sends) | today's |
| `POST /api/push/closed` | bearer | `{ endpoint, tags: [tag, newestId][] }` (a notification tapped or swiped away, reported by the worker; or closed by the server's own page) | 204 |
| `POST /api/inbox/:id/read` | bearer | none | today's |

- `GET /api/shell`: `origin` is the server's `publicOrigin`, so the shell can confirm it reached what it asked for. `iconUrl`/`maskableIconUrl` are absolute hash URLs, or `null` for the default (the shell draws the Brownie mark). `allowed` is `isClientOrigin(request Origin)`, false when there's no Origin. `apps.origins` is `clientOrigins` (public: the Settings read-only group and the invite link use it). Everything here is public anyway (the name and icon are in the manifest, the VAPID key is public) (**P**, A16).
- `/api/shell/unread` and `/api/inbox/unread-count` call the same service function, `inbox.unreadCount(user)`. There's one owner for the number and two thin routes (**P**, A8). The number is unread Inbox items for that person, the same one a push carries (design question 7).
- The push routes, the two routes the push worker calls (dismiss report, mark read on a notification action) and the bearer sign-out are today's routes. Once in the contract, their request and response shapes may change only additively.

### 5.3 The one-time add code (design §9.3; P, A17, 3/5)

The design's "Open in the Brownie app" lands a person in the app without a second sign-in.

- Mint: `POST /api/shell/codes` (session, same-origin only: no CORS) → `{ url, expiresAt }`. It is refused with 409 `apps_off` when `clientOrigins` is empty. The URL is `<first client origin>/add?server=<host>#code=<code>`: built from configuration, never hard-coded (**P**). The code sits in the **fragment**, so it never reaches the shell host's request logs or a Referer.
- A link arrival (`?server=`, with or without `#code=`) stops at Continue: nothing is discovered, framed, claimed or stored before that click.
- Mechanism: better-auth's `oneTimeToken` plugin with `storeToken: "hashed"`, `expiresIn: 2` (minutes), `disableClientRequest: true` and `disableSetSessionCookie: true`. Our routes call `auth.api.generateOneTimeToken` and `auth.api.verifyOneTimeToken` server-side. The plugin's own `/api/auth/one-time-token/verify` is refused to clients in `hooks.before`, because it returns the **generating** session (the browser tab's), which must never leave the server.
- Claim: `POST /api/shell/claim` from an allowed origin. The plugin consumes the code (single use) and finds its session's user. The route then creates a **new session** for that user (`internalAdapter.createSession`), so the device gets its own session and the browser tab keeps its own (**P**). A used, expired or unknown code gets 400 `code_invalid`, all three the same. Rate limit: 10 claims per minute per IP (the existing rate-limit helper if one exists, else a small in-memory window, one process, ADR 0013).
- The shell then frames the server with that token handed over (§5.4 `token`), and shows a toast naming the account it was signed in as: "Added mindmount · signed in as Dana (dana@example.com)." (**CPO**: the guard against T13; no confirm step, no trust-bar change; nothing for a password sign-in in the frame, where you typed your own account). A failed claim falls back to the frame's own sign-in under the trust bar.
- Why the plugin and not our own table: it already stores hashed, expiring, single-use values in better-auth's verification table. The wrapper adds only the new session and the refused client path (**P**: framework first).
- If the stack needs room, the code can ship after the shell, with "one more sign-in" as the v1 fallback (**CPO** via the CTO). **TL**: it stays in the shell PR's server half (about 1 day).

### 5.4 postMessage

**Envelope.** Every message is `{ brownie: "shell", v: number, type: string, ...payload }`. Receivers drop anything whose `brownie`/`v`/`type` doesn't parse, whose `v` isn't the negotiated version, or whose sender fails the checks below. Unknown types are ignored.

**Checks on every receive (P, A7, A9).**
- In the **shell**: `event.origin === workspace.origin` **and** `event.source === thatFrame.contentWindow`. The message is attributed to that workspace only.
- In the **frame**: `event.origin === shellOrigin` (from the embed parameter, validated in §7.1) **and** `event.source === window.parent`.
- **Sends**: the shell always posts with `targetOrigin = workspace.origin`, never `"*"`. The frame always posts with `targetOrigin = shellOrigin`.
- Every value is treated as untrusted data: strings are rendered as text (never HTML), numbers are clamped, and paths go through the URL builder (§5.5).

**Frame → shell.**
| type | payload | shell does |
|---|---|---|
| `ready` | `{ contract: { version, min } }` | sends `token` (if it holds one for this workspace) and **then** `shell-state`, in that order |
| `signed-in` | `{ token: string }` | stores the token for this workspace; ends the trust bar; may show the notify strip. Also sent after every boot whose session check succeeded (idempotent) |
| `signed-out` | `{}` | drops this workspace's token; unsubscribes its push; shows the trust bar "Signed out of …". Also sent after a boot whose session check failed (no token, or an expired one) |
| `route` | `{ path: string }` (path + search + hash, server-relative, without the embed parameter) | mirrors to `/w/<host><path>` with `history.replaceState` |
| `title` | `{ title: string }` (at most 200 characters) | the window title: "(badge) title" (design §7.1) |
| `unread` | `{ count: number }` (an integer ≥ 0) | updates the tile and badge |
| `open-popup` | `{ path: string }` | opens `https://<host><path>` in a popup (§7.3) |
| `open-switcher` | `{}` | opens the phone switcher drawer |
| `open-notifications` | `{}` | opens the shell's Notifications sheet |
| `key` | `{ key: "1" … "9" }` | switches to the nth workspace (installed app only) |

**Boot order (from the frame check).** Messages from one window arrive in order, so the frame knows it has received any `token` once `shell-state` arrives.

**Shell → frame.**
| type | payload | frame does |
|---|---|---|
| `shell-state` | `{ theme: "light" \| "dark", insets: { top, right, bottom, left }, visible: boolean, othersUnread: number, notifications: "on" \| "off" \| "blocked" \| "install-first" \| "unsupported", installed: boolean, shortcuts: boolean }` | turns on embedded mode at the first one; applies them; sent again whenever any field changes |
| `token` | `{ token: string }` | stores it and signs in |
| `navigate` | `{ path: string }` | routes in-app to `path`. Only for jumps that start in the shell (a deep link or notification click for a live frame); the frame's own navigations never echo back |
| `sign-out` | `{}` | signs out (the server call), clears its token, then posts `signed-out` |

`visible` folds the agreed `visibility` message into `shell-state`. The frame's presence (§7.2) uses `document.visibilityState === "visible" && shellState.visible` (**P**, A6). The shell sends `visible: false` to every frame whenever it is hidden itself, and `true` only to the frame on screen. `shortcuts` says whether ⌘1–9 are the app's (the installed app), so the frame knows whether to forward `key` and show the shortcuts row.

### 5.5 The frame URL (P, A12)

**History (measured).** Mirroring the frame's route with `pushState` in the shell is broken: both pushes land in the joint history, giving two entries per navigation, so Back flip-flops. `replaceState`-only mirroring works in Chromium and WebKit: native Back and Forward walk the frame's own entries, the shell URL follows `/w/<host>/<path>`, and reload and deep links restore. So the shell never `pushState`s for a frame navigation. Its one push is a workspace switch.

One function in the shell, `frameUrl(host, path)`: `new URL(path, "https://" + host)`, then assert that `url.origin === "https://" + host` (so `//evil`, `https:…` and the like throw), then set `embed=<shell origin>` and `v=<negotiated version>` (§5.1). The frame uses that `v` for every message from the first `ready` on, and refuses embedded mode (behaving as in its own tab, posting nothing) if it isn't within its own `[min, version]`, so the handshake never depends on a message both sides can read (**TL**, from the builder check). Deep links, `route`, `navigate`, notification clicks and the add flow all go through it, or through its inverse `shellPath(host, url)`, which strips `embed` and `v`. One function also canonicalizes hosts (**P**, A10): lowercase, IDN to punycode, drop `:443`, no path, no trailing dot; local and private names are refused per check 3b (single-label, localhost, .local, .home.arpa, .internal, .lan, IP literals); anything else is refused with the design's check-2 message.

## 6. Workspace identity

A workspace is identified by its **host** (`host[:port]`, canonical, §5.5), in shell URLs `/w/<host>/<path>` and as the key of its record (**P**, A10, 3/5). The origin is the server's security identity: tokens, CORS and frame-ancestors are all bound to it, a server that moves host is a new server to the shell, and readable links work for a teammate who has added the same server. That goes against Or's default of a stable id (D8) in letter but fits its intent. Or reviews it.

## 7. Embedded mode in apps/web

### 7.1 Entering it
- The frame URL carries `embed=<shell origin>`. On load, apps/web enters **embedded candidate** mode when `window.parent !== window` and `embed` is present, and the origin is in the server's client origins, which the app reads from `/api/shell` (`apps.origins`, one source). Where `location.ancestorOrigins` exists (Chromium, WebKit), `ancestorOrigins[0]` must equal it too. frame-ancestors (§4.3) already limits who can frame at all.
- A candidate posts `ready` to `window.parent` with `targetOrigin = shellOrigin`, and becomes **embedded** only on the first valid `shell-state`. Until then, and forever when framed by anything else, it behaves exactly as in its own tab (design §8).
- **No signed-out first paint:** a candidate holds its first session check (`GET /api/me`) until the first `shell-state`, so a `token` the shell sent first is used, and it never flashes its sign-in page. With no `shell-state` within 3 s, it gives up embedded mode and boots as in its own tab. After the check it posts `signed-in {token}` or `signed-out` (§5.4).
- The shell origin is kept in `sessionStorage` (inside `try/catch`; when storage throws, an in-frame reload falls back to the URL's `embed`, which the shell always sets), so an in-frame reload stays embedded.
- Measured limits of a cross-origin frame: it can't ask for notification permission (denied at once in both engines), so the shell asks (design §7.2). `autofocus` is ignored, so nothing may depend on it. It must not register the server's `sw.js`.
- One module, `lib/embedded.ts`, owns: the state (`useEmbedded()`), the message bus (send, receive, the checks of §5.4) and the derived values (theme, insets, visibility). Components read it; none talk to `postMessage` directly.

### 7.2 What changes (design §8 in full; CPO)
Install and notify strips: not drawn. User menu: Install app and the Theme group not drawn; Notifications opens the shell's sheet (`open-notifications`), its state from `shell-state.notifications`; Sign out signs out of this workspace and tells the shell (`signed-out`); Open in the Brownie app not drawn. The sidebar header's wordmark becomes the team row (design §3.2; `open-switcher`, `othersUnread`, the nav-button dot). Theme from `shell-state.theme`, never stored. Insets from `shell-state.insets` instead of `env()`, if the check confirms iOS gives a frame no `env()` insets (pending). Same-server links navigate in place and never open a new tab, **in every mode** (one code path; the old new-tab behaviour wasn't a product decision, **CPO**). External links open a new window. `title` on every route change, `route` on every navigation, `unread` on every change of the count. The shortcuts sheet gets "Switch workspace · ⌘1–9", and ⌘/Ctrl+1–9 is forwarded as `key` when `shell-state.shortcuts`. Auth pages show the team name and icon in the wordmark's place when they aren't the defaults (in every mode, design §13.6). The offline page and the service worker are not registered in embedded mode (the shell owns workers).
- **Presence**: the visibility the web app reports on its socket becomes `document.visibilityState === "visible" && (!embedded || shellState.visible)`, in one function (**P**, A6).
- **Nothing navigates top** (**P**, A20): sign-out, "open in its own tab" and any future OAuth go through popups or `open-popup`. The sandbox (§8.3) enforces it.

### 7.3 Sign-in, sign-up and popups in the frame
- The frame shows the server's own sign-in or sign-up page, whatever methods it has. Today that's email and password, which work in the frame with the bearer token (§4.6).
- On success it posts `signed-in {token}` (taken from `set-auth-token`).
- **Popup providers** (none exist today; the contract is ready for them): the frame opens the provider in a popup itself (`allow-popups-to-escape-sandbox`). The popup's last page is on the server's origin, top-level and first-party. It posts `signed-in {token}` to `window.opener` (the frame) with `targetOrigin` = the server's own origin, then closes. If the browser won't let the frame open it, the frame sends `open-popup {path}` and the shell opens it: `about:blank` first, `opener` set to null, then the validated same-origin URL. The trust bar shows the waiting line until the window closes, or the blocked line if `window.open` returns null. The popup has no opener, so it can't navigate the shell or post to it. A token relay through the shell, for providers that need it, is built with the first such provider and its own threat review (R15). **The popup URL's `embed` is attacker-controlled** (anyone can open `https://<server>/sign-in?embed=https://evil.example`), so the popup posts **only if `embed` passes the same allowed-client-origin check as the frame** (§7.1), through one helper, `postTokenToOpener`, in `lib/embedded.ts`. Otherwise it posts nothing and stays a normal sign-in page (**P**, review finding A). The helper and its crossing test ("a popup whose `embed` isn't an allowed origin posts nothing") ship in PR1b, ahead of any popup provider, which must use it. The server side of popup providers is built with the first such provider; the shell side and the contract ship now.

### 7.4 Open in the Brownie app (design §9.3; CPO)
After an invite sign-up, before onboarding, apps/web shows the step (never for the bootstrap owner, never in embedded mode). It also appears as a user-menu item, only when `apps.origins` isn't empty. It calls `POST /api/shell/codes` and opens the URL in a new tab. "Continue in the browser" goes on to onboarding.

## 8. The shell app (apps/shell)

### 8.1 Stack (P, A11)
React + Vite, a static build, TypeScript, Zod from `@brownie/shared` (the contract module). TanStack Router like apps/web (**P**, 2/5). If it fights the `replaceState` mirroring, a hand router of about 30 lines with the reason stated in the PR. Design tokens and base styles are shared with apps/web, not copied: they move into a small shared stylesheet both apps import. The shell UI follows the approved design: rail, phone drawer and 48px header, Add a server and its checks (with the copy fix below), the trust bar, first run, states, the Notifications sheet, app menu, theme, remove and sign-out, reorder, ⌘1–9.

**Copy fix (CPO ruling, confirmed by the CPO):** design §4.2 check 6 and §6 Not allowed say "in the server's Settings". Both read "An admin can allow web.runbrownie.com in the server's configuration."

### 8.2 Storage
IndexedDB, database `brownie-shell`, store `workspaces` keyed by host: `{ host, origin, name, iconUrl, order, muted, token | null, pushSubscriptionId | null, contract: { version, min }, lastPath, lastSeen }`. The service workers read the same store (same origin). App settings (device notifications on or off, strip dismissals) go in store `app`, and the workers' per-workspace unread counts (for the badge sum) in store `unread`. The one exception is the theme preference, in `localStorage["bwn-shell-theme"]`: painting the right theme before first render needs a synchronous read, done by an external `theme-boot.js` (the CSP forbids inline scripts). It is not a secret. Tokens never go in `localStorage`.

### 8.3 The frame element (P, A13 and A20, 4/5; pending the check)
```html
<iframe src="{frameUrl}" title="{team name}"
  sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals allow-forms"
  allow="clipboard-read; clipboard-write; fullscreen"
  referrerpolicy="no-referrer"></iframe>
```
The frame is cross-origin to the shell, so the sandbox is enforced: the frame can't navigate the top (no top-navigation flags), so a hostile server can't replace the app with a look-alike shell page. Isolation of storage and DOM comes from the origins. **Measured (drop-one test):** needed are `allow-scripts`, `allow-same-origin`, `allow-popups`, `allow-downloads` and `allow-forms`, plus `allow="clipboard-write; fullscreen"`. `allow-popups-to-escape-sandbox` stays for real providers' pages. `allow-modals` stays because the web app's leave guards use `window.confirm` (the check didn't exercise them). `allow-forms` is needed because Chromium and Firefox block React form submission in a sandboxed frame without it: the submission is blocked before the submit event fires, so the form's handler never runs (found by the PR3b browser e2e; the frame check missed it because it never submitted a real form). `allow-storage-access-by-user-activation` wasn't needed, so it's dropped (narrowest set). `clipboard-read` stays in `allow`: the browser view's Paste button reads the clipboard, which works in Chromium. In WebKit it's refused, and the button falls back to its paste field, as it does today. If something later needs a flag, the narrowest flag that fixes it is added (for example `allow-top-navigation-by-user-activation`, never the plain flag). The sandbox attribute is never removed. If no narrow flag fixes it, it goes to Or through the CTO (**P**). No camera or microphone until a feature needs them.

### 8.4 Frames kept alive (design §2.3; P, A6 and A19)
Up to `LIVE_FRAMES` frames stay loaded: **5 on desktop, 3 on a phone** (a coarse pointer or a viewport under 768px). The least recently used beyond that is unloaded and reopens at its last path. Measured: about 45 MB per extra live frame (Chromium PSS, idle Inbox, each in its own renderer), 588 MB for five. The constants cite it. An unloaded frame posts nothing; its unread comes from polling and push.

### 8.5 Unread and badge
Live frames post `unread`. Workspaces with **no live frame** are polled with `GET /api/shell/unread` every 60 s while the shell is visible, and on focus (**P**, A8). Pushes also carry `unread` (§9.2). Badge = the sum over workspaces that notify (not muted) (**CPO**). It's set with `navigator.setAppBadge` by the page and by the workers, and the window title's "(n)" uses it too.

### 8.6 Discovery and the add checks
The design's checks 1–8 run in order. Check 4 (reachable) and 5 (is Brownie) both come from `GET /api/shell`: a network error is check 4 (certificate errors aren't distinguishable from a page, so the copy for 4 covers both), and a non-JSON or invalid shape is check 5. Check 6 is `allowed === false`. Check 7/7b come from §5.1. Check 8: the host is already in the store. Discovery runs again for each workspace on start, on focus at most every 10 minutes, and on Check again. It updates the name, icon and states.

### 8.7 CSP and headers (P, A11)
Every shell response:
```
Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:;
  connect-src https:; frame-src https:; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'none';
  form-action 'self'; frame-ancestors 'none'; require-trusted-types-for 'script'
Referrer-Policy: no-referrer
X-Content-Type-Options: nosniff
Permissions-Policy: camera=(), microphone=(), geolocation=()
```
`frame-src` and `connect-src` are `https:` because people add arbitrary servers. `style-src` allows `'unsafe-inline'` because the reused apps/web components (radix-ui, vaul, sonner) inject `<style>` elements at runtime; the boundary is that no injected script runs, so `script-src` stays `'self'` with no `unsafe-*`, plus Trusted Types. The CSP source says so in a comment, and a test asserts `script-src` never gains `unsafe-inline` or `unsafe-eval` (**P**, A21, 3/5). Style hashes don't work: react-remove-scroll's injected value isn't constant. `index.html`, the manifest and the workers are served `Cache-Control: no-store`. Hashed assets are `immutable`, and worker URLs are versioned (T-19's CDN lesson). There's no third-party script and no inline script or style. The same headers go in the Pages `_headers` file and in the tarball's README (§10).

## 9. Push per workspace

### 9.1 Workers and subscriptions (Or; P, A14)
- One worker script, `/sw.js?v=<build>` (at the root, so its maximum scope already covers every `/w/<host>/`), registered once per workspace with scope `/w/<host>/`, and once at `/` (**TL**, from the builder check). Static hosting then needs no per-host files. Every registration runs the same code and reads its host from its own scope. All of them cache the shell's build for an offline launch: network-first for navigations, falling back to the cached `index.html`, so the installed app opens offline and shows the design's offline states. Only the per-workspace registrations subscribe to push. The push logic (show, dismiss, badge, click) moves out of `apps/web/public/sw.js` into a shared module, `packages/shared/src/push-worker/` (plain JS-compatible TS, built into both the server's `sw.js`, which becomes a build output rather than a file in `public/`, and the shell's worker). It is parametrized by the base path, the API base and how to get the token (the cookie for the server's own, IndexedDB for the shell's), so there is one implementation.
- Pages outside a registration's scope must wait on `registration.active` (or its `statechange`), never `navigator.serviceWorker.ready`, which never resolves outside the page's own scope (measured).
- Subscribing: with the permission granted (the design's single ask, §7.2), the shell's worker registration for that host calls `pushManager.subscribe({ applicationServerKey: discovery.push.key })`, then `POST /api/push/subscriptions` with the bearer. It stores the returned `id`. Safari needs `subscribe` as the first call in the tap (T-19): the Turn on handler subscribes the current workspace first, then the others.
- **Mute** = `DELETE /api/push/subscriptions/:id` plus `subscription.unsubscribe()`; **unmute** subscribes again (design §7.3). **Removing a workspace** unsubscribes, deletes the subscription, unregisters that worker and signs out (**P**, A14).
- Isolation: each server only ever receives its own workspace's subscription (T-19's finding that VAPID binding isn't enforced).

### 9.2 Payloads (contract)
Today's notification payload `{ title, body, tag, key, newestId, url, itemIds }` and the dismiss payload gain `unread: number` (additive). `url` is a server path; the worker maps it with `frameUrl`'s inverse into `/w/<host>/<path>`, with the origin assertion (**P**, A14). Click: focus a shell window and tell it to switch to that workspace and path, else open `/w/<host>/<path>`. If the workspace was removed, open the last workspace (design §7.1). The worker's fetches (`/api/push/dismissable`, `/api/push/closed`, `/api/inbox/:id/read`) go to `origin + path` with the bearer token from IndexedDB. A notification shows the workspace's team icon (discovery's `iconUrl`, only on the workspace's own origin), else the Brownie icon; the badge is always Brownie's.

Every workspace's pushes arrive on the shell's one origin, so they share Chrome's small per-origin budget of pushes that show nothing (past it, Chrome shows its own "This site has been updated in the background"). A dismiss is such a push, so the worker reports each notification tapped or swiped away (`POST /api/push/closed`), and the server sends that device no dismiss for it.

### 9.3 Titles (CPO)
- The server leads titles with the team name when it isn't the default: "mindmount · @cto: …". With the default name it sends no prefix ("@cto: …").
- In the shell with **two or more** workspaces, the worker makes sure every title has a prefix: if the server sent none, it adds the workspace's name ("Brownie · @cto: …"). When two workspaces share a name, it adds the host: "Brownie (other.example.org) · @cto: …".
- To let the worker tell a prefix from text, the payload carries `team: string` (the name the server used, or `""` when none), additive.

## 10. Hosting, release and CI

### 10.1 Builds
`pnpm --filter shell build` → `apps/shell/dist` (static). The shell's version is the repo version. About shows it and the contract version (design §2.5).

### 10.2 Release asset (P, A5)
`release.yml` builds the shell and attaches `brownie-shell-<version>.tar.gz` (the dist plus a README with the required headers from §8.7 and how to set `BROWNIE_CLIENT_ORIGINS` on the servers) to the GitHub Release. Brownie itself has no server image (the README: running it in a container isn't supported yet); nothing about that changes.

### 10.3 Contract tests and the compatibility job (P, A5 and A9)
- Contract tests (apps/shell, vitest): the shell's client code against a real server (`makeTestApp`) over HTTP, plus the postMessage handlers of both sides against `shell-contract.ts` fixtures. They run in normal CI against main.
- A compatibility job in `ci.yml`, written now: it resolves the latest release tag (`gh release view --json tagName`), checks that tag out into a second directory, installs and builds it, starts its server against a Postgres service container, and runs main's HTTP contract tests against it (**TL**: there is no server image to start). With no release, or a release older than contract v1 (`/api/shell` answers 404), it skips with a visible notice. It turns itself on with v0.0.1, with no follow-up PR and nothing for Or to do.

### 10.4 Cloudflare Pages (Or; P, A15)
The last PR alone: a workflow deploying `apps/shell/dist` to the Pages project when `apps/shell/**` or `packages/shared/src/shell-contract.ts` changed on main, plus the `_headers` file. Or creates the project and DNS and adds the secret (`CLOUDFLARE_API_TOKEN`). The PR says so in one line.

## 11. Threat model

Assets: each server's session tokens (in the shell's IndexedDB, and in a frame's partitioned storage on path b), each workspace's push subscription, and the person's data on each server.

| # | Threat | Mitigation |
|---|---|---|
| T1 | **A malicious server** (added by the person, or a typosquat) tries to get another workspace's token | Tokens are posted only with `targetOrigin` = their own server's origin. Frames are cross-origin to the shell and to each other, so they can't read the shell's storage. Messages from a frame are origin+source checked and attributed to that workspace only, and its values are rendered as text, clamped, or path-checked (§5.4, §5.5). |
| T2 | A malicious server phishes the person's other sign-ins (fake sign-in page, fake shell) | The trust bar shows the real origin, drawn by the shell (design §4.3). The sandbox without top navigation stops the frame from replacing the app with a look-alike (§8.3). `open-popup` only opens paths on the frame's own origin. |
| T3 | **A malicious page frames a server, or opens its sign-in popup** (clickjacking, or getting the token handoff) | `frame-ancestors 'self' <client origins>` on every HTML response (§4.3). Embedded mode needs an `embed` origin in the server's client origins, `ancestorOrigins` agreeing, and a valid `shell-state` from `window.parent`. A sign-in popup posts its token to its opener only when its `embed` passes the same check (§7.3). The token is only ever posted to a validated origin. Crossing tests: an `embed` the server doesn't allow means nothing is posted, both framed and as a popup. |
| T4 | **XSS in the shell** reads every token | Strict CSP with Trusted Types, no inline script, no third-party code, no HTML from servers ever rendered, icons only through `<img>` (§8.7). Residual: a compromised shell deploy or host reads every token. Deploys are CI-only from main with Or's secret, and an operator can set `BROWNIE_CLIENT_ORIGINS=none` or point it at their own shell. |
| T5 | XSS in one server's UI | It stays in that server's origin: its own token at most, never another workspace's (the frames approach). |
| T6 | CSRF | The cookie stays `SameSite=Lax`, as today. No partitioned or `SameSite=None` cookie (§4.6). |
| T7 | Signed-link leakage | 60 s life, bound to a live session and an exact path and query, `sig` redacted in logs, `no-referrer` (§4.6). |
| T8 | Add-code theft | 32 random bytes, hashed at rest, 120 s, single use, in the fragment (not logged), and the claim is rate-limited. The claim yields a new session the person can see and revoke. |
| T9 | Push cross-delivery | Each server only receives its own subscription (separate scope, separate subscription). The push service doesn't enforce VAPID binding (T-19), so subscriptions are never shared or sent elsewhere. |
| T10 | Open redirect or navigation through `route`/`navigate`/deep links/notification URLs | One URL builder with an origin assertion (§5.5). |
| T11 | A hostile workspace floods messages | Unknown or invalid messages are dropped. The shell processes at most 50 messages per second per frame and drops the rest. |
| T12 | A widened allowlist through the app | Client origins are config only, never a team setting (§4.1). |
| T13 | Add-code login CSRF: a member mints an Open in the Brownie app link and sends it to a victim, whose app is then signed in to that server as the member | **Accepted (P, 3/5):** it needs an account on that team's own server, so the attacker is already a teammate. The code is single use and expires in 120 s. **Guard (CPO):** an add through a code shows a toast naming the account (§5.3). |

## 12. The PR stack

Each PR is its own branch, stacked on the previous one. A PR over about 1,500 changed lines (excluding generated files) is split by the plan (**P**, A15).

1. **PR1, spec + server and embedded mode**, split by the plan (about 3,000 lines) into **PR1a** server and contract (`spec/workspaces`, this PR) and **PR1b** web: Settings → Team, titles and auth pages, embedded mode (`feat/workspaces-embedded`). Together: this spec and the design file; client origins and CORS; frame-ancestors; `/api/shell` and `/api/shell/unread`; team name and icon (server and Settings → Team, including the read-only Apps group); the manifest route and favicon; `shell-contract.ts`; embedded mode in apps/web (§7, except the cookie); presence. The PR says that signing in inside a cross-site frame needs PR2, in every browser.
2. **PR2, signed links** at the 11 sites and the bearer token in the frame (§4.6).
3. **PR3, the shell** (apps/shell): everything in §8, the add flow, contract tests; and its server half: the add code (`/api/shell/codes`, `/api/shell/claim`, §5.3) with the invite step and the Open in the Brownie app menu item in apps/web (§7.4), which only make sense once a shell can claim (**P**, A17).
4. **PR4, push per workspace**: the shared push-worker module, the shell's workers, payload `unread`/`team`, title prefixes, mute and unsubscribe, the badge.
5. **PR5, release and compatibility**: the tarball on releases, the compatibility job.
6. **PR6, Cloudflare Pages deploy** (Or adds the secret).

The plans split PR3 into 3a core (skeleton, discovery, add checks, first run), 3b frames (bus, live frames, token flow, trust bar, states), 3c chrome (rail, drawer, menus, unread, badge) and 3d the add code. PR4 becomes 4a, the shared push-worker module and payload fields, and 4b, the shell's workers. Plans: `docs/superpowers/plans/2026-12-16-workspaces-pr{1..6}-*.md`.

## 13. Left to the builder
- The exact module layout inside apps/shell and the component split (follow apps/web's conventions).
- The rate-limit helper for `/api/shell/claim` (reuse one if it exists).
- Copy outside the design's §11 (errors from the icon route reuse the design's strings).
- How the Settings → Team crop UI is built (design §9.1 says what it does).

## 14. Decision record (summary)

The full log, with alternatives, answers, certainty and reasons, is the decision issue's first comment. Where this spec departs from the brief Or confirmed:
- `/api/shell` answers every origin and says `allowed`, rather than "answers allowed origins only": otherwise "doesn't allow this app" can't be told from "not a Brownie server" (**P**, A16).
- The brief's signed links stand: the check rejected a partitioned cookie (§4.6, with the measurements).
For Or to review (certainty 3 or lower): A21 (`style-src 'unsafe-inline'`), A4/A18 (icon mechanics), A6 (frames kept alive), A10 (host as id), A11 (router), A15 (PR boundaries), A17 (the add code via better-auth's one-time token).
