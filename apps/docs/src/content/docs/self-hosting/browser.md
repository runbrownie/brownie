---
title: Built-in browser
---

Brownie can run a real Chromium for each agent, in its own container. The agent drives it with `agent-browser`, and Brownie keeps it up while the agent is awake, so cookies and sign-ins last across the agent's sleeps.

Removed: `register_viewport` and bring-your-own browsers (the agent-browser stream relay and the `base:browser` image). Agents that used Camoufox must sign in again.

## Turn it on

The Browser setting is off by default, and only people can change it: the **Browser** checkbox in the agent's Configuration (or a profile's Configuration tab), or `browser: { enabled: true }` in the agent's `agent.yaml` or a profile's `profile.yaml`. An agent can't turn it on for itself, and an agent looking at a configuration never sees the section. An agent that needs the browser can ask for it with the `request_access` tool (capability `browser`); a person approves the request from chat or the Inbox, and the setting is turned on the same way. See [Requesting access](../../concepts/form-requests/#requesting-access). The Browser view of an agent with the setting off links straight to it (Open configuration), and Agent details shows the browser's state (Awake, Sleeping, Starting…, Off, Can't reach or Unavailable) with a link to the view or, when it's off, to the setting. On a setup that can't run the browser (see [Supported setups](#supported-setups)), the setting shows a warning; saving it on is still allowed. Changing it restarts the agent's session to apply it. A profile's setting is copied into an agent when the agent is created from it, so editing a profile later changes no existing agent.

Turning it off removes the browser container: at once for an agent that is not running, or when a running agent's session restarts. The browser's profile (cookies and sign-ins) stays with the agent's drive folder until the drive folder is deleted.

## What the agent gets

An agent with the setting on has `agent-browser` already pointed at its own browser. It runs `agent-browser open <url>` and the rest as usual, and never launches another browser or passes `--headless`. The browser starts on the agent's first command: a cold start takes about a second and a half. The first ever start downloads the browser image, which can take a minute; the agent is told to try again.

If a command fails, the agent is told what it means: 504 means the browser is starting, 502 means it couldn't start (a notice says why), and 423 means a person has taken it.

## Lifecycle

- The browser starts when the agent first uses it and stays up while the agent is awake. It has no idle timer of its own.
- When the agent hibernates, Brownie closes the browser gracefully and stops its container. A graceful close keeps cookies and the open tabs, and they come back on the next start.
- If the browser has to be force-stopped (Brownie falls back to `docker stop` when the graceful close doesn't finish), tabs and cookies are not restored: the next start opens one empty tab and anything not yet written to disk is lost.
- When Brownie shuts down, awake browsers are closed gracefully, except the browser of an agent with an open handoff request: it stays running across the restart.
- Terminating or archiving an agent removes its browser container. A browser container whose agent Brownie doesn't know is left alone; remove it with `docker rm -f` and its name (`docker ps -a --filter label=io.brownie.browser-of` lists browser containers).

## Watch and take over

Open the agent's page and switch to the Browser view. Everyone signed in can watch. The view is read-only until someone takes over. Watching never starts a sleeping browser; Take over does.

- **Take over** pauses the agent: its open turn is interrupted and anything sent to it is held. You then drive the browser with mouse and keyboard.
- **Stop and take over** appears when the agent has background tasks running. Takeover is refused while they run. This button stops them, and they can't be restarted. The agent is told you stopped them.
- Everyone watching sees whatever the page shows while you type, so a password you type is hidden only if the page masks it.
- **Hand back** ends the takeover. You can add a note ("signed in"), which the agent reads when it wakes. Held messages follow it.
- The takeover also ends by itself after 10 minutes without input, or when the driver's connection has been gone for 2 minutes. The agent is told which.
- If Brownie restarts during a takeover, the takeover ends and the agent is told.

### Tabs

Above the page, the tab row lists the browser's tabs, the one in front marked. Watchers see the list as text. While you drive, a click on a tab (or Enter on it) brings it to the front, and its × (or the Delete key on a focused tab) closes it. The tabs are one stop for the Tab key: the arrow keys, Home and End move between them. The last tab can't be closed, and there is no button to open one: links and the agent open tabs. While the pointer or focus is in the row, the tabs keep their places and widths, so a tab the page opens never moves another one under your click; the new order applies when you leave the row. The row lists up to 50 tabs and then says how many more there are. On a phone the tab count sits at the end of the address row; while you drive it opens a list of the tabs.

### Address bar

Under the tabs, the address shows the page's host, with the part that names the site in full ink, so a look-alike address stands out. International addresses show in their `xn--` form, the port is never shown, and an `http://` page is marked "Not secure". The page's title is in the address's tooltip; nothing the page controls is ever a link.

While you drive, the address is a field: click it (or press ⌘L / Ctrl+L while the page has the keyboard), type an address and press Enter to go there. Only `http://` and `https://` addresses are accepted, and an address without a scheme gets `https://`. Anything else, a search phrase included, says "Type a web address (http or https)". Esc puts the address back. On a phone, tap the host to type an address.

### Paste

While you drive, paste with ⌘V / Ctrl+V on a desktop: it goes through the focused frame into the page's focused field. On a phone, tap a text field in the page, then **Paste** in the strip; the browser may show its own Paste prompt first. If the clipboard can't be read, a "Paste here" field opens inline: long-press it and choose Paste. Pasted text is cut at 10,000 characters, and the strip says so when it was cut. It is sent to the browser and never kept or shown.

### Phone keyboard

On a phone the keyboard opens on its own when you tap a text field in the page. The **Keyboard** toggle forces it open or shut, and its press holds until you toggle it again. The keyboard never resizes or moves the frame: it covers the bottom, and if the focused field would be hidden, the page image lifts until the field is clear. What you type goes to the browser through a password-style field, so it suits sign in forms but has no autocorrect, voice, emoji or CJK input, and password-manager fill doesn't work through it.

## Handoffs

An agent that needs a person at its browser calls `request_handoff` and ends its turn. It needs the Browser setting on; otherwise it is told to ask a person to turn it on. The request goes to the person it names, or by default to the first person up its reporting line, as an Inbox item, and is resolved on hand back. Cancelling a takeover leaves the request open. An agent has one open request at a time. A new one to the same person updates it in place (the reason changes, the Inbox item is unread again, and the 24 hours start over); a new one to someone else replaces it, and the old Inbox item is marked read. A request nobody answers expires after 24 hours: the person's Inbox is told, and the agent gets a notice. While a request is open the agent doesn't hibernate, and Stop crons waits for the hand-back.

## Crons while paused

A session cron that fires while a person has the browser is skipped, not replayed. So is any other turn Brownie didn't start, such as a background task finishing. When the agent wakes, its notice lists what it skipped, so it can catch up. Messages, wakes, scheduled messages and task messages are not skipped. They are held and delivered after the notice.

## Proxy

A person can send the browser's traffic through a proxy, in the same Browser setting. In Configuration, **Add a proxy** under the Browser checkbox opens Server, Username and Password (a picker of team secrets, with **New secret** to create one), and **Remove proxy** drops it. In the file:

```yaml
browser:
  enabled: true
  proxy:
    server: socks5://proxy.example.com:1080
    username: alice      # optional
    password: proxy-pw   # optional: the name of a secret
```

- `server` is `http://` or `socks5://`, then `host:port`, with no path and no credentials in it. HTTPS sites work through either type. An `https://` proxy address is refused, and so is an IPv6 host.
- A `username` needs a `password`.
- `password` is the **name** of a team secret, not the password itself. The secret's value can't contain `@`, quotes or spaces. Saving a changed Browser setting checks the value (the Password field says "This secret has @, quotes or spaces"), from an agent's Configuration or `agent.yaml` and from a profile's Configuration tab; saving a `profile.yaml` file directly checks only that the secret exists. The value is checked again when the browser starts: if a secret is later changed to a bad value, the next start fails, the agent gets a notice, and the Browser setting shows an issue.
- The proxy is for the browser only. The agent's own traffic (its shell, its tools, the model) does not go through it.
- A proxy change applies at the browser's next restart: Brownie puts the browser to sleep to apply it, and if a person has taken it over or a handoff request is open, it waits until that ends. Changing the secret's value doesn't put the browser to sleep: it applies at the browser's next start.
- With a proxy set, the browser also runs with Chromium's `--webrtc-ip-handling-policy=disable_non_proxied_udp`, so WebRTC doesn't reveal your computer's address. In Brownie's check, a page with no STUN server gathered no candidate at all with a proxy, and one local (mDNS) host candidate without.
- The password never goes into the browser's flags, the process list, an event, a log line or the agent's environment. This follows Brownie's secrets model: an agent that is allowed to edit its own secrets mapping could map the secret itself. That is the same for every secret, and is tracked as [issue #299](https://github.com/runbrownie/brownie/issues/299).

## Memory and size

Each awake browser uses about 580 MB of memory. There is no cap. The browser image is a separate image from the agent's, pulled the first time it's needed.

## Files

- Uploads come from the agent's own files. A Docker agent's browser sees the agent's home read-only, so a file on the drive has to be in the home to be uploaded. A Host agent's browser sees its drive folder read-only, at the same path the agent sees. `agent-browser upload <selector> <path>` works with any file there.
- Downloads land in `downloads/`: a Docker agent's in a volume of its own, a Host agent's in its drive folder. There is no size cap and no cleanup.
- `agent-browser download <selector> <path>` is refused over CDP. The agent clicks the download link instead, then reads the file from `downloads/`.

## Supported setups

Only setups someone has checked are listed as supported:

- Linux with rootful Docker: checked in CI and on a Linux host.
- Docker Desktop for Mac and for Windows: unverified. They are expected to work, but nobody has checked yet.

The browser runs on the agent's runner, on that runner's own Docker: a Docker runner's agents get a browser next to them on their network, and this machine's Host agents get one on this machine's Docker. An SSH Host runner has no Docker, so its agents have no browser. Not supported: rootless Docker and Brownie running as root. On these the agent still runs, but its browser doesn't start, and the agent gets a notice.

## Prerequisites

The browser container needs Docker on the agent's runner (this machine's Docker, for a Host agent). A Host agent also needs `agent-browser` on the host, at the version Brownie expects (`images/base/agent-browser-version`, currently 0.45.0): `npm i -g agent-browser@0.45.0`. If it is missing or a different version, the agent still starts, with a notice. Docker agents get `agent-browser` from the `base` image.

## Limits

1. **The agent drives a signed-in browser, so it can read what the browser holds, including cookies** (through CDP: `Network.getAllCookies`, agent-browser's `cookies`). Hiding the profile folder only stops copying the files.
2. **Host agents run as the same OS user** and are usually in the `docker` group. They can reach the browser's published port, read the profile folder, or `docker exec` into the browser container and read its token there, so the takeover cut can't be enforced against them. A Docker agent can't do any of that, with Docker inside or not: the token is never on a disk, and Brownie reaches the browser over TLS with a certificate the browser makes at each start and Brownie pins, so nothing that crosses the agent's network gives the token away.
3. **Anything an agent prepared before a takeover** is not stopped by the cut. For example, a page script it injected, or a local process it detached on a local runtime.
4. **The browser is detectable as automated by sites that look for agent-browser's `Runtime.enable` trace.** Cloudflare's managed checkbox fails with agent-browser's own click, so the agent asks for a handoff and a person clicks it. CreepJS rates the container 44% "like-headless" because there's no GPU.
5. **Some sites may refuse a sign-in from a cloud server.** Sites see the server's address, unless you set a [proxy](#proxy) for the browser.
6. **The browser reaches your LAN** like any desktop browser on this computer. A Docker agent's browser is covered by the [hardening](/self-hosting/hardening/) egress rules once you add them; a Host agent's isn't.
7. **A proxy carries browser traffic only.** The agent's own traffic isn't proxied. The proxy password is a team secret, and like every secret an agent allowed to edit its own secrets mapping could map it ([#299](https://github.com/runbrownie/brownie/issues/299)).
8. **Memory:** about 580 MB per awake browser. There's no cap.

## Security

- Only signed-in people reach the Browser view, through the same auth as the app's WebSocket. Agents can't connect to it.
- Typed input is never logged or stored. It is not in events, log lines or queues.
