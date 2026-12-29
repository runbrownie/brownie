---
type: Design
title: Brownie app shell (workspaces)
description: "The shell at web.runbrownie.com: a dark 56px workspace rail on desktop and a switcher drawer from the server's own sidebar on phones, Add a server with ordered checks and the server's own sign-in under a shell-drawn trust bar, one-line workspace states, one notification permission with a per-workspace Notify switch, a minimal embedded mode, a team name and icon in Settings → Team, and an Open in the Brownie app step after invites."
tags: [design, workspaces, shell, pwa, push, settings]
generated: { by: "claude-code/claude-opus-5-5", at: "2026-12-16T01:30:00Z" }
x-of-generated-note: "product designer (of-product-desginer), from the CPO's brief; approved by the CPO 2026-12-16 (Or asked the CPO to approve this design)"
sources:
  - id: brief
    resource: /initiatives/workspaces-app.md
    title: Workspaces initiative
---

# Approved by the CPO (2026-12-16)

Or asked the CPO to approve this design without waiting for Or. The design below is the designer's proposal, unchanged; these rulings apply on top of it and win where they differ.

## CPO rulings

- **Allowed apps stay an operator setting** (section 9.2 changes). Or confirmed "an operator setting" for allowed client origins. The switch and the extra addresses are set in the server's configuration, not edited in the UI. Settings → Team shows the **Apps** group **read-only**: "Allow the Brownie app: On" (or Off) and the other addresses, with the note "Set in this server's configuration." The "doesn't allow this app" copy changes accordingly: "An admin can allow web.runbrownie.com in the server's configuration."
- **Open questions 1–13:** all accepted as proposed. Notably: ⌘/Ctrl+1–9 only in the installed app (3); the team icon as favicon and installed icon, with name-only as the v1 fallback if costly (8); the shell owns one theme (9); the one-time add code on the invite step, with one more sign-in as the v1 fallback if the CTO finds it too large (13).
- **Out, as the initiative says:** http and local-network servers (the check 3b copy stays), native apps, the relay.

---

# The Brownie app shell (workspaces): the proposal

Status: proposal for the CPO's approval. Author: Designer. Brief: `briefs/workspaces-shell.md`. Basis: the initiative (`docs/product/initiatives/workspaces-app.md`), DESIGN.md as rebranded on `feat/brownie-palette` (Cocoa & caramel: Paper and Fudge in light, neutral greys in dark, Caramel only for live), my PWA design, and the current web app (`app-sidebar.tsx`, `auth-card.tsx`, `sign-up.tsx`, the Team settings page, the install and notify strips, the Notifications sheet). Nothing here is built or tried on a phone. Where I need the shell contract to carry something new, section 12 lists it for the CTO.

## 0. In brief
1. **Desktop:** a 56px **workspace rail** at the far left, dark in both themes (Fudge in light, the dark rail grey in dark), one 40px icon tile per workspace, a **+** and an app-settings button at the bottom. It is chrome, so it is the one dark plate in a light app, and the server's own sidebar stays untouched beside it.
2. **Phone:** no permanent chrome at all. The workspace is full screen. The switcher is a bottom drawer opened from the **team row at the top of the server's own sidebar drawer** (embedded mode sends the shell a message), with a dot on the server's nav button when another workspace has unread. With one workspace nothing changes except that row.
3. **Add server:** one field on a page in the shell's own column. Five checks in order, each with its own sentence. Then the frame shows **the server's own sign-in page** under a one-line **trust bar** that the shell draws (name, real address, Cancel), so a mistyped address can't pass for the real one.
4. **States** replace the frame with one plain line and its actions: loading, unreachable, signed out, "Update this server to use it in the app", "doesn't allow this app", "Update the app".
5. **Notifications:** one permission for the app, asked after the first sign-in (one strip, the PWA rules). A shell Notifications sheet: the device switch, then a **Notify** switch per workspace. Mute means the shell removes that workspace's push subscription, because iOS forbids dropping a push silently. Badge = unread across workspaces that notify.
6. **Embedded mode** hides what the shell already does (install strip and item, the sheet's device switch, the Theme group) and swaps the wordmark in the sidebar for the team's icon and name. Same-server links never open a new tab.
7. **Team name and icon** are a new top group on Settings → Team, saved by the page's save bar, icon cropped in place. Defaults: the name "Brownie", the Brownie mark.
8. **Invite:** after the password is set, a full-screen step in the auth column: **Open in the Brownie app** (one-time link, no second sign-in) or **Continue in the browser**. The same action stays in the user menu.

---

## 1. Principles I held to
- **The shell is a container, not a second app.** No header, no titles, no search of its own on desktop. Its only chrome is the rail (desktop), the trust bar (only while signing in) and the states.
- **Caramel stays for live.** Selection, unread and attention never use it. Selection is a Paper ring, unread is a Paper count, a problem is `crimson`.
- **Keep the server UI's own structure.** Embedded mode changes a few things and never re-lays-out a page.
- **No motion on a high-frequency surface.** Switching workspaces is instant (no cross-fade, no slide). Only spinners move.
- **One plain line for a state**, no illustration, as DESIGN.md says.

---

## 2. Desktop: the rail

### 2.1 Layout (≥ 768px)
```
┌──┬──────────────┬────────────────────────────────────────────┐
│▣ │ server's own │  server's own page (frame)                 │
│▢ │ sidebar 240  │                                            │
│▢ │              │                                            │
│＋│              │                                            │
│  │              │                                            │
│⚙ │              │                                            │
└──┴──────────────┴────────────────────────────────────────────┘
 56
```
- **Rail:** 56px wide, full height, background `brand-fudge` in light and `dark-rail` in dark (in dark it meets the dark sidebar, so a 1px `dark-rule` separates them). It has a fixed width and never collapses. It is drawn even with one workspace (the + must be findable); with none, it isn't drawn (section 5).
- **Tile:** 40×40, radius `xl` (8.4px), the workspace's icon (the team icon, or the Brownie mark on a Fudge tile by default). 8px gap, 8px padding, starting 8px from the top. Unselected tiles sit at 72% opacity; hover 100%.
- **Selected:** a 2px Paper ring with 2px of rail between ring and tile, and a 3px × 20px Paper bar on the rail's left edge. It never uses Caramel or any status shape.
- **Unread:** a count pill at the tile's top-right, 16px high, Paper fill, Fudge text 11px/600 tabular, `99+` cap, with a 2px rail-colour outline so it cuts into the tile. A muted workspace shows no number, only an 8px hollow Paper ring when it has unread.
- **Attention** (unreachable, signed out, too old, not allowed): the tile drops to 40% opacity and a 14px round chip at the bottom-right holds a 10px alert glyph in `dark-crimson` on the rail colour. The tooltip says why ("mindmount · Can't reach it").
- **Muted:** a 14px `BellOff` chip at the bottom-right, same chip shape, Paper 70%.
- **Pending add** (while signing in to a new server): a temporary tile at the end with the server's icon at 60% opacity; Cancel (the trust bar's) removes it.
- **+ tile:** 40px, 1px dashed Paper 40% outline, `Plus` 16px, labelled "Add a server". Always after the last workspace.
- **Bottom:** an icon button (`SlidersHorizontal`, 40px, tooltip "App settings") opens the app menu (2.5).
- **Tooltips** appear on the right after 400ms: the name, and under it the address (muted) **only when two workspaces share the name**. The state, when there is one, is a third line.
- **Context menu** (right click, long-press, or the Menu key on a focused tile), in order: **Mute notifications** / **Unmute notifications**, **Reload**, **Open in its own tab**, **Move up**, **Move down** (omitted at the ends), **Sign out of mindmount**, **Remove mindmount…**. The same menu is the ⋯ on a phone row.
- **Keyboard:** the rail is one toolbar (roving focus, ↑/↓ move, Enter opens, Shift+F10 the menu). F6 moves between rail and frame. Selecting a tile moves focus into the frame. A visually hidden "Skip to workspace" link comes first in the tab order.

### 2.2 Order and reorder
Order is the order added; **v1 has Move up / Move down in the menu**, not drag (works the same with a keyboard and a thumb, and costs a day less). The order matters because ⌘1–9 follows it.

### 2.3 Switching
Clicking a tile shows that workspace's frame at once. Frames already loaded stay loaded (up to 5, least recently used unloaded beyond that and shown with the loading state when reselected, at the page they were on). The unselected frames keep running so their unread counts stay live.

### 2.4 Keyboard switch
- **⌘1–9 (Ctrl+1–9 elsewhere)** switch to the nth workspace, **in the installed app only**, because in a browser tab the browser keeps them for its own tabs. In a browser tab no switch shortcut is offered, and the menu items show none.
- They work while the frame has focus too: embedded mode forwards just these keys to the shell (section 12). ⌘K is never touched; it stays the server UI's palette and works when the frame has focus.
- The server UI's `?` shortcuts sheet gets a row in embedded mode: "Switch workspace ⌘1–9".

### 2.5 App menu (the bottom button; on a phone, the switcher's footer)
**Notifications** (shows On, Off, Blocked or Install first, as the server menu did, opens the sheet, section 7), **Theme** (System, Light, Dark; a radio group), **Install app** (only where it can install and isn't), **About** (the version of the app and the shell contract, and a link to the docs). No Sign out here: sign-out is per workspace.

---

## 3. Phone: the switcher

### 3.1 Why there, and the three I rejected
The server UI already owns the top of the screen and its own nav drawer on a phone. The switcher goes **inside that drawer's first row**, because that is where a person already goes to change context, and the shell then adds no height to any page.
- Rejected: a **bottom tab bar of workspaces**. It fights the composer and the server's own bottom controls, and it costs 56px on every screen.
- Rejected: a **top bar**. It costs 44px of a 700px screen for a control used a few times a day.
- Rejected: an **edge swipe**. It collides with iOS back and with the drawer swipe.

### 3.2 The team row (server side, embedded mode only)
In the server's sidebar (drawer) header, the wordmark is replaced by one row: the team **icon (28px) and name** (Archivo 15/600), a `ChevronsUpDown` at the right, and the other workspaces' **unread count** (a plain muted number) before the chevron when it isn't zero. Tapping it sends `open-switcher`. The server's nav button (the one that opens the drawer) shows a 6px `ink` dot when other workspaces have unread, from the shell's `shell-state` message. On desktop the same row replaces the wordmark with the name and icon (no chevron, since the rail is there).

### 3.3 The drawer
A bottom drawer over the frame (the standard sheet). Title **Workspaces**.
```
 Workspaces                                              ✕
 ─────────────────────────────────────────────────
 [icon] mindmount                              ✓        row 56px
        mindmount.example.com            (only if the name repeats)
 [icon] Brownie                          3     ⋯
 [icon] Brownie  ·  muted                🔕    ⋯
        other.example.org
 ─────────────────────────────────────────────────
 ＋  Add a server
 🔔  Notifications                         On
 ◐  Theme                             System
 ⬇  Install app
```
- Rows are 56px (64px with the address line), the icon 40px, the unread count at the right (`99+` cap; a muted workspace shows a `BellOff` instead), a **check** on the current one (selection is a check mark, never a status shape), and a ⋯ (40px) with the same menu as the rail tile. Tapping the row switches and closes the drawer.
- The footer rows are the app menu plus **Add a server**, each 48px.
- With one workspace the drawer is the same, with one row.

### 3.4 When the frame isn't there
The shell's own states and pages (first run, Add server, unreachable and the like) have no server sidebar to host the row, so they draw a **48px header** (the standard `PageHeader`): the workspace's icon and name, `ChevronsUpDown`, opening the same drawer. On Add server and first run it shows "Brownie" with no chevron when there are no workspaces.

### 3.5 Installed app
Top safe area: the shell fills it with the page ground and passes the insets to the frame (section 12); bottom likewise. The shell sets `overscroll-behavior: none`.

---

## 4. Add a server

### 4.1 Where
`web.runbrownie.com/add` (also `/add?server=<host>` from the invite step, with the field filled and the checks run on load). It is a normal page in the content area of the shell, with the rail beside it on desktop, in the auth-page column (22rem): no panel, no illustration.

```
 Add a server                                   (Archivo 22/700)
 Enter the address of your Brownie server.      (muted 14)

 Server address
 [ brownie.example.com                        ]
 We'll connect over https.                      (note line)

 [ Continue ]    Cancel                         (back to the last workspace; absent on first run)
```
- Autofocus on fine pointers, not on touch. Keyboard type `url`, no autocapitalise, no autocorrect, 16px. Enter submits.
- The field takes `host`, `host:port` or a full `https://` URL and trims paths and a trailing slash. The note line reserves its space (an error replaces it with the alert icon and `crimson`; nothing below moves).
- **Continue** is the primary (40px on touch); while it works it reads **Checking…** with a spinner, and the field is read-only. Checks run in this order and stop at the first failure.

### 4.2 The checks and what each says
| # | Check | Failure copy (on the note line unless stated) | Action |
|---|---|---|---|
| 1 | Not empty | Enter your server's address. | |
| 2 | Parses as an address | That doesn't look like an address. Try brownie.example.com. | |
| 3 | https only | The app connects over https only. | Ghost **Use https://host** (rewrites the field, doesn't submit) |
| 3b | Local or private (`localhost`, `*.local`, IPs) | Local and private addresses aren't supported yet. Use the server's public https address. | |
| 4 | Reachable, certificate valid | Can't reach host. Check the address, and that the server is running. · A certificate error: host's certificate isn't trusted. The app only connects to servers with a valid certificate. · No network: You're offline. | **Try again** |
| 5 | Is a Brownie server (discovery answers) | host doesn't look like a Brownie server. | |
| 6 | Allows this app | host doesn't allow this app. An admin can allow web.runbrownie.com in the server's Settings. | Ghost **Open host** (its own tab) |
| 7 | Contract version supported | Update this server to use it in the app. host runs Brownie 1.4, older than this app supports. | **Open in its own tab** |
| 7b | Server newer than the shell | This server needs a newer app. | **Reload to update** |
| 8 | Already added | host is already in your workspaces. | **Open it** |
Errors for 6, 7 and 7b appear as a block under the field (a sentence and its action), not on the note line, because they carry an action. Everything validates on submit, never while typing.

### 4.3 Signing in: the trust bar
After the checks pass, the content area shows the **server's own sign-in page in the frame**, whatever methods it offers, with Google-style providers opening in a popup that returns to the frame. Above the frame the shell draws one 40px **trust bar** on the page ground with a `rule` hairline under it:
```
 [icon]  Signing in to mindmount  ·  mindmount.example.com                    Cancel
```
- The address is the real origin the shell is framing, drawn by the shell, so the page inside can't dress up as another server. It is muted-mono (`Geist Mono` 13px).
- **Cancel** is a ghost button and removes the pending tile and returns to the page before.
- A popup in progress replaces the line with "Waiting for the sign-in window… · Cancel", as the onboarding method rows do. If the browser blocks the popup: "Your browser blocked the sign-in window. Allow pop-ups for this app, then try again." with **Try again** (the server's own page shows it, so this string is the server's to render).
- When the server reports `signed-in`, the bar goes, the pending tile becomes a normal workspace, and **you land in that workspace** on the page the server chose (onboarding for a new account, the Inbox otherwise). The notification strip (section 7.2) may follow.
- On **signed out** later the same bar returns for an existing workspace, reading "Signed out of mindmount · mindmount.example.com" without Cancel.

---

## 5. First run (no servers)
At `web.runbrownie.com`, no rail (nothing to put in it), the auth-page column centred:
```
 [Wordmark]                                   (h-8, mb-10, as the auth pages)
 Add your Brownie server                      (Archivo 22/700)
 Brownie runs on your own server. Enter its address to sign in here, alongside any other servers you use.

 Server address
 [ brownie.example.com ]
 We'll connect over https.
 [ Continue ]
 ──────────────────────────────────────────────
 Don't have a server yet? Set one up           (a text link to the docs)
 Got an invite? Open the link you were sent; it goes to your server's page.
```
- It is the same field and checks as 4. On a phone, the 48px header is absent here; the Wordmark is the top.
- Install: the shell's own install strip (one line on the page ground with a `rule`, DESIGN.md's rules: Install first, then Turn on notifications, Not now 14 days then never) shows here on a phone after the second day of use, **above** the column. It never shows inside a workspace; embedded mode hides the server's own copy (section 8).
- Removing the last workspace returns here.

---

## 6. States of a workspace
The shell replaces the frame with one centred line, a muted second line, and the actions. Each also marks the tile (2.1) and the drawer row.

| State | When | Line | Second line | Actions |
|---|---|---|---|---|
| **Loading** | The frame is loading | the loading mark (the unlit Brownie mark, after 300ms; nothing if faster) | | |
| **Unreachable** | The frame didn't load, or the server stops answering | Can't reach mindmount. | mindmount.example.com didn't answer. Your other workspaces aren't affected. (Offline: You're offline.) | **Try again** (primary), **Open in its own tab**, a ⋯ with Remove… |
| **Signed out** | The server reports `signed-out`, or its token expires | Signed out of mindmount. | The server's own sign-in page follows. (The trust bar shows over its page: no state page is drawn, the frame's page is the state.) | The page's own |
| **Too old** | Contract version unsupported | Update this server to use it in the app | mindmount runs Brownie 1.4, which is older than this app supports. An admin can update it. Until then it works in its own tab. | **Open in its own tab** (primary), **Check again** |
| **Not allowed** | The server stops allowing this app | mindmount doesn't allow this app | An admin can allow web.runbrownie.com in the server's Settings. | **Open in its own tab** (primary), **Check again** |
| **Needs a newer app** | Server newer than the shell | This server needs a newer app | Reload to update the app. | **Reload** |
- Auto-retry: unreachable retries after 5s, 15s, 60s, then every 5 minutes, and at once when the device comes back online; it stops showing "Try again" as a spinner while a retry runs ("Trying…").
- **Loading** never shows a skeleton of the server's UI (the shell doesn't know it); it shows the mark only.
- A frame that loads but the server answers 5xx is the server's page; the shell doesn't paint over it.
- States stay on one workspace; a person can always switch away, and the rail's other tiles and unread keep working.

---

## 7. Notifications

### 7.1 Titles and the badge
- **Titles** carry the team name, first, as the server sends them: "mindmount · @cto: Needs a secret". The copy rule is the PWA design's (who and how many, never text). When two workspaces share a name, the shell's service worker adds the host: "Brownie (other.example.org) · @cto: …" (open question 10).
- **The app badge** (the installed app's icon, the tab title's "(3)") is the **sum of unread across workspaces that notify**. A muted workspace adds nothing and shows only the hollow ring on the rail. The tab or window title is the frame's page title with the badge before it: "(3) Inbox · mindmount".
- **Tap:** opens the app, the workspace the notification came from and the page it names (`/w/<id>/<path>`); if the app is open it focuses and switches. If that workspace has been removed, the app opens on its last workspace.

### 7.2 The permission ask
One prompt for the whole app, never one per workspace.
- **When:** the first time a workspace finishes signing in and the permission is still undecided. A **notify strip** (the PWA design's: one line on the page ground, `rule`, no box) shows above the frame: "Get notified when agents need you in mindmount?" with **Turn on** and **Not now**. In the browser on iOS it reads "Install the app to get notifications." with **Install** (iOS requires the installed app), as the PWA design does.
- **Rules:** Not now hides it 14 days, the second time for good; deciding ends it; it never animates. Turn on triggers the browser's prompt.
- **After it's granted**, adding another workspace subscribes it silently when the shell's device switch is on. No new strip, no new browser prompt; the sheet shows the new row on.

### 7.3 The shell's Notifications sheet
From the app menu (and the server's user-menu item, which sends `open-notifications`). A right sheet (420px, no Save; a bottom drawer on a phone):
```
 Notifications                                                ✕
 ───────────────────────────────────────────────────────────
 This device
 Notify on this device                          ( ● )         (ink, never Caramel)
 Help line that changes with the state (off, turning on, on, blocked, install first, unsupported)

 Workspaces
 [icon] mindmount                               ( ● )  Send a test
 [icon] Brownie                                 (   )
        other.example.org                                        (only if the name repeats)
 Muted workspaces don't send notifications or add to the badge.

 What you get
 Who needs you and how many, never what they wrote. Nothing for what you have open in front of you.
```
- The device switch turns all workspaces off or on. A workspace's **Notify** switch is the per-workspace mute, the same as **Mute notifications** in the tile menu. **Send a test** is a ghost button shown on rows that are on.
- **Mute = off:** the shell removes that workspace's push subscription and tells the server (`push-unregister`); unmuting subscribes again. A mute is not a silent drop in the service worker, because iOS revokes a site that receives pushes it doesn't show.
- There is no "Other devices" list here; each server's own Notifications sheet (opened in its own tab) still lists that server's devices.

---

## 8. Embedded mode: what the server UI changes
Minimal and listed in full. Everything else is the Brownie UI at that server's version.

| Where | In embedded mode |
|---|---|
| **Install strip, notify strip** | Not drawn (the shell owns both, 5 and 7.2). |
| **User menu: Install app** | Not drawn. |
| **User menu: Notifications** | Stays, in its place; opens the shell's sheet (`open-notifications`). Its right-hand state (On, Off, Blocked, Install first) comes from `shell-state`. |
| **User menu: Theme** | Not drawn: the app has one theme, owned by the shell (App settings) and sent in `shell-state`. The server's own stored theme is untouched in its own tab. |
| **User menu: Sign out** | Stays, signs out of this workspace only, and tells the shell. |
| **User menu: new item "Open in the Brownie app"** | Not drawn (already there). In its own tab it appears (section 9.3). |
| **Sidebar header** | The wordmark is replaced by the team row (3.2): icon, name, and on a phone the switcher chevron and others' unread. |
| **Safe areas** | The server UI uses the insets the shell sends instead of `env()` (to be confirmed in the automated frame check). |
| **Links** | A link to the same server never opens a new tab; it navigates in the frame (a signed link for a download or raw file stays as it is). External links open as usual, outside the app. |
| **Document title** | Sent to the shell on every route change. |
| **Shortcuts sheet** | One extra row: "Switch workspace · ⌘1–9", and ⌘/Ctrl+1–9 is forwarded to the shell (installed app only). |
| **Auth pages inside the frame** | With a team name or icon set, the page shows them in the Wordmark's place ("Sign in to mindmount"); with the defaults, the Wordmark as now. |
| **Offline page** | Not used; the shell draws "Can't reach mindmount." |
The server detects embedded mode by being framed by an allowed origin and answering the shell's first message; the server UI never changes its behaviour when it is only framed by something else.

---

## 9. The server side

### 9.1 Settings → Team: name and icon
The Team page (`/settings/team`) gets a first group, **Workspace**, above Warm window:
```
 Workspace
 Name
 [ mindmount                                  ]        24 / 40
 Shown in the Brownie app, in notifications and in this server's tab title. Leave empty for "Brownie".

 Icon
 [ 64px preview ]   Upload image    Reset to default        (Reset only when custom)
 Square, at least 256 × 256. PNG, JPG or WebP.
```
- Saved by the page's **one save bar** (page ground, hairline, only with unsaved changes), same as the rest of the page: a changed name or icon is a dirty field. People who can open Settings → Team can edit it; others see the page as today.
- **Name:** soft limit 40 characters (the counter shows from 32 and turns `crimson` with the alert icon past 40; it never stops typing). Empty means the default **"Brownie"**, shown as the field's placeholder, and the shell and tab then say "Brownie".
- **Icon:** the default is the **Brownie mark on a Fudge tile**, never a guess, labelled in the note "Brownie mark (default)". **Upload image** opens the file picker. The chosen image is cropped **in place**: the preview grows to a 192px square crop with the image behind it, drag to position, a zoom slider underneath, **Use this image** and **Cancel** below. The crop becomes a 256×256 PNG held until Save. A too-small image: "Use an image at least 256 × 256." A wrong type or over 2 MB: "Use a PNG, JPG or WebP under 2 MB." (SVG isn't accepted: it can carry script.)
- **Tab, favicon, app name:** the tab title is the name ("mindmount", or "Brownie"). A custom icon becomes the favicon and the installed app's icon (open question 8). The installed app name (`manifest name`, `apple-mobile-web-app-title`) is the team name.
- **Where the shell shows them:** the tile, the drawer row, the Notifications rows, push titles, the trust bar, the team row.

### 9.2 Allowed apps (operator setting)
On the same page, a second group **Apps** with one switch, ink: **Allow the Brownie app** · "Lets web.runbrownie.com hold this server as a workspace." On by default. Under it, **Other app addresses** (a list of https origins, Add and Remove) · "Addresses of other Brownie apps you host, one per line." Both changes save with the page's save bar and take effect for new sign-ins; a person already in the app sees the "doesn't allow this app" state on its next check.

### 9.3 Invite: "Open in the Brownie app"
Invite links keep going to the server's own address. After sign-up with an invite, **before onboarding**, a full-screen step in the auth column (no rail, no panel; it is not drawn when the page is framed):
```
 [team icon 40]  mindmount                                   (the Wordmark when default)
 You're in.                                                  (Archivo 22/700)
 Open mindmount in the Brownie app to have all your servers in one place, with notifications on your phone.

 [ Open in the Brownie app ]
 [ Continue in the browser ]   (ghost)

 You can add it to the app later from your account menu.     (muted)
```
- **Open in the Brownie app** opens `web.runbrownie.com/add?server=<host>&code=<one-time code>` in a new tab. The shell exchanges the code for this workspace's token, so **there is no second sign-in**; the frame lands on the server's next page (onboarding for a new person). A code that expired or was used falls back to the server's own sign-in page inside the frame, under the trust bar.
- **Continue in the browser** goes on to onboarding here.
- Shown once, **only after an invite sign-up** (not the first, bootstrap owner) and not when the server can't support it (too old for itself is not a case; a server with the app switched off in 9.2 hides it).
- The same action stays as a user-menu item, **Open in the Brownie app**, in the server's own tab or installed app, for anyone, any time.

---

## 10. Remove, sign out, reorder
- **Sign out of mindmount** (menu): no confirm; it signs out on the server, removes that workspace's push subscription, and the frame shows its sign-in page under the trust bar. The workspace stays in the rail. There is no toast, because the page itself is the answer.
- **Remove mindmount…** (menu): a centred confirm, because it signs you out and ends its notifications. Title **Remove mindmount from this app?** Body "You'll be signed out here and stop getting its notifications. Nothing changes on the server, and you can add it again." Buttons **Cancel** and **Remove mindmount** (the standard confirm; not red, since nothing is lost). After it the next workspace opens; with none, first run.
- **Reorder:** Move up / Move down (2.2). v1 needs it only because ⌘1–9 follows order, and the menu is enough.

---

## 11. Copy (every new string)
| Where | String |
|---|---|
| Add page title | Add a server |
| Add page intro | Enter the address of your Brownie server. |
| Field label · placeholder · note | Server address · brownie.example.com · We'll connect over https. |
| Buttons | Continue · Checking… · Cancel · Try again · Use https://host · Open host · Open in its own tab · Check again · Reload · Reload to update · Open it |
| Check errors | Enter your server's address. · That doesn't look like an address. Try brownie.example.com. · The app connects over https only. · Local and private addresses aren't supported yet. Use the server's public https address. · Can't reach host. Check the address, and that the server is running. · host's certificate isn't trusted. The app only connects to servers with a valid certificate. · You're offline. · host doesn't look like a Brownie server. · host doesn't allow this app. An admin can allow web.runbrownie.com in the server's Settings. · Update this server to use it in the app. host runs Brownie 1.4, older than this app supports. · This server needs a newer app. · host is already in your workspaces. |
| Trust bar | Signing in to mindmount · host · Cancel · Waiting for the sign-in window… · Signed out of mindmount · host · Your browser blocked the sign-in window. Allow pop-ups for this app, then try again. |
| First run | Add your Brownie server · Brownie runs on your own server. Enter its address to sign in here, alongside any other servers you use. · Don't have a server yet? Set one up · Got an invite? Open the link you were sent; it goes to your server's page. |
| States | Can't reach mindmount. · host didn't answer. Your other workspaces aren't affected. · You're offline. · Trying… · Signed out of mindmount. · Update this server to use it in the app · mindmount runs Brownie 1.4, which is older than this app supports. An admin can update it. Until then it works in its own tab. · mindmount doesn't allow this app · An admin can allow web.runbrownie.com in the server's Settings. · This server needs a newer app · Reload to update the app. |
| Rail and menus | Add a server · App settings · Workspaces · Mute notifications · Unmute notifications · Reload · Open in its own tab · Move up · Move down · Sign out of mindmount · Remove mindmount… · Skip to workspace |
| Tooltip states | Can't reach it · Signed out · Needs an update · Doesn't allow this app · Muted |
| Remove confirm | Remove mindmount from this app? · You'll be signed out here and stop getting its notifications. Nothing changes on the server, and you can add it again. · Cancel · Remove mindmount |
| App menu | Notifications · On · Off · Blocked · Install first · Theme · System · Light · Dark · Install app · About · Brownie app 1.0 · contract 1 |
| Notify strip | Get notified when agents need you in mindmount? · Turn on · Not now · Install the app to get notifications. · Install |
| Notifications sheet | Notifications · This device · Notify on this device · Workspaces · Send a test · Muted workspaces don't send notifications or add to the badge. · What you get · Who needs you and how many, never what they wrote. Nothing for what you have open in front of you. (the device help line states are the PWA design's) |
| Team row (server, embedded) | (the team name) · Switch workspace · ⌘1–9 |
| Settings → Team | Workspace · Name · Shown in the Brownie app, in notifications and in this server's tab title. Leave empty for "Brownie". · Icon · Upload image · Reset to default · Square, at least 256 × 256. PNG, JPG or WebP. · Brownie mark (default) · Use this image · Cancel · Use an image at least 256 × 256. · Use a PNG, JPG or WebP under 2 MB. · Apps · Allow the Brownie app · Lets web.runbrownie.com hold this server as a workspace. · Other app addresses · Addresses of other Brownie apps you host, one per line. |
| Invite step | You're in. · Open mindmount in the Brownie app to have all your servers in one place, with notifications on your phone. · Open in the Brownie app · Continue in the browser · You can add it to the app later from your account menu. |
| User menu (server) | Open in the Brownie app |
Words: a **workspace** is a server as the app shows it, a **server** is the thing you add and own. The app says "Add a server" and "Workspaces", never "team" except in Settings → Team.

---

## 12. What this needs from the shell contract (for the CTO)
New messages and fields beyond the initiative's list, all small:
| Message | From → to | For |
|---|---|---|
| `shell-state` | shell → frame | theme, safe-area insets, other workspaces' unread (number), notifications state (On/Off/Blocked/Install first), whether the installed app |
| `open-switcher` | frame → shell | phone team row |
| `open-notifications` | frame → shell | user-menu item |
| `key` | frame → shell | forwards ⌘/Ctrl+1–9 only |
| `title` | frame → shell | the tab and window title |
| `push-unregister` / `push-register` | shell → server | mute and unmute |
| one-time add code | server → shell | the invite step's link and **Open in the Brownie app** |
| `discovery` fields | server → shell | name, icon URL, contract version, server version, push key, whether apps are allowed |
| `sign-out` | shell → frame | menu item |

---

## 13. DESIGN.md amendments (exact)
**13.1 New section, after Components → Navigation: "App shell (web.runbrownie.com)".**
> **App shell.** The Brownie app is a separate, small web app that holds many servers as workspaces. Each workspace is that server's own UI in a frame. The shell's chrome is only the **rail**, the **trust bar**, and its states and pages (Add a server, first run, Notifications, App settings). It has no header, title or search of its own on desktop.
> - **Rail** (from 768px): 56px wide, `brand-fudge` in light and `dark-rail` in dark with a 1px `dark-rule` against the dark sidebar, never collapsing. One 40px tile per workspace (the team icon, or the Brownie mark on a Fudge tile) at 72% opacity, 100% on hover; the selected tile has a 2px Paper ring with a 2px gap and a 3px × 20px Paper bar on the rail's edge. Unread is a Paper count pill (Fudge text, 11px/600 tabular, `99+`) at the tile's top-right; a muted workspace shows a hollow ring instead of a number; an attention state (unreachable, signed out, too old, not allowed) drops the tile to 40% and adds a `dark-crimson` alert chip bottom-right; mute adds a `BellOff` chip. Selection, unread and attention never use Caramel. A dashed 40px + tile and an App settings button follow. Tooltips give the name, and the address only when two workspaces share the name.
> - **Phone:** no chrome. The switcher is a bottom drawer opened from the team row at the top of the server's own sidebar drawer (a message from the frame), which shows the team icon and name, a switcher chevron and other workspaces' unread; the nav button carries an `ink` dot when others have unread. A shell state or page draws a standard 48px header with the same control.
> - **Trust bar:** while signing in to a server, a 40px line on the page ground with a `rule` hairline shows "Signing in to <name> · <address in mono>" and Cancel. The address is drawn by the shell.
> - **States** replace the frame with one centred line, a muted second line and actions: loading (the unlit mark after 300ms), unreachable, signed out, too old, not allowed, needs a newer app. Switching workspaces has no animation.
> - **Keys:** ⌘/Ctrl+1–9 switch workspaces in the installed app only, and the server UI forwards them from inside the frame; ⌘K is never taken.

**13.2 Components → User menu.** Add: "In embedded mode (framed by the Brownie app) the menu drops Install app and the Theme group, keeps Notifications (it opens the shell's sheet) and Sign out (this workspace only). Outside the app it adds **Open in the Brownie app** when the server allows the app."

**13.3 Components → Install and notify strip.** Add: "In embedded mode neither strip is drawn: the shell draws them, once per app."

**13.4 Components → Notifications sheet.** Add: "In the Brownie app the sheet is the shell's: the device switch, then a Notify switch per workspace (the mute), Send a test on rows that are on, and a muted workspace removes its push subscription. The server's own sheet is unchanged outside the app."

**13.5 Components → Settings.** Add: "**Team** opens with a Workspace group: Name (a soft limit of 40; empty means "Brownie") and Icon (the Brownie mark on a Fudge tile by default; an upload is cropped in place to a 256px square and saved with the page's save bar), then an Apps group with the Allow the Brownie app switch and Other app addresses. The name is the tab title and app name, and the icon the favicon and installed icon."

**13.6 Components → Auth pages.** Add: "With a team name or icon set, the auth card shows them where the Wordmark is."

**13.7 Components → Invite.** Add: "After an invite sign-up and before onboarding, a full-screen step in the auth column offers Open in the Brownie app (a one-time link, no second sign-in) and Continue in the browser. It shows once."

## 14. Open questions (each with my proposal)
1. **Rail colour.** *Proposal:* Fudge in light (the one dark plate), `dark-rail` in dark. It reads as the container and avoids a second light sidebar next to the server's.
2. **Phone switcher.** *Proposal:* the team row in the server's drawer plus the nav-button dot (section 3). It costs no height; it needs one small change in the server UI and one message.
3. **Shortcuts.** *Proposal:* ⌘/Ctrl+1–9 in the installed app only; none in a browser tab, because the browser owns them there. An alternative for tabs (⌥⌘1–9) clashes with typing on Windows layouts, so I left it out.
4. **Identical tiles.** Several default-icon workspaces look the same. *Proposal:* do nothing in v1 beyond tooltips with the address and the order; an admin can set a distinct icon, and the rail's menu shows names.
5. **Reorder.** *Proposal:* Move up / Move down, no drag, in v1.
6. **Frames kept alive.** *Proposal:* keep up to 5, unload the least recently used, reopen at the page it was on. The CTO may lower the number if memory on phones says so.
7. **Unread meaning.** *Proposal:* the count is unread Inbox items for that person, the same number a push carries, so the rail, the badge and notifications agree.
8. **Team icon in the favicon and installed icon.** *Proposal:* yes: server-generated from the 256px PNG on a Fudge tile (maskable with padding); the default stays the Brownie icons. If this is costly, v1 can ship with the name only.
9. **One theme.** *Proposal:* the shell owns the theme in the app and sends it to frames, so two workspaces never differ.
10. **Duplicate names in notifications.** *Proposal:* the shell's service worker adds the host in brackets after the team name only when two workspaces share it ("Brownie (other.example.org) · @cto: …").
11. **Safe areas in a frame.** *Proposal:* the shell sends the insets and the server UI uses them; the automated frame check should confirm that iOS gives an iframe no `env()` insets.
12. **Mute durations.** *Proposal:* on or off only in v1 ("Mute for an hour" can follow).
13. **The one-time add link (invite step).** *Proposal:* as in 9.3, with the sign-in page as the fallback; if the CTO finds it too large for the first stack, v1 ships the step with the plain add link and one more sign-in.

## 15. Left out on purpose
Workspace folders, drag to reorder, a unified inbox across workspaces, per-workspace themes, a workspace search, mute durations, a shell-level palette, an account for the shell itself, and anything for http or local servers.
